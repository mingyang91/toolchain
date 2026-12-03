// main.swift — macOS 空间音频 ＋ AirPods 头部姿态探针
//
// 两件事：
//   1. 试听：戴 AirPods 亲耳比较「苹果 AVFoundation 的定位渲染」和「Chrome 内置 HRTF 的定位」。
//   2. 头部姿态：用 CMHeadphoneMotionManager 读 AirPods 转头姿态，打印到 stdout，
//      或用 Chrome Native Messaging 的帧格式送给扩展。默认关闭。
//
// 编译：./build.sh（见 README.md「构建」一节）。产物是应用包 build/WhitedSepulchreProbe.app，
//   可执行文件在包内的 Contents/MacOS/probe，build/probe 是指向它的符号链接。
// 运行：./build/probe -h
//
// 启动方式的判定、状态帧和前台授权的等待规则在 hoststatus.swift，前台授权的窗口在 authorize.swift。
//
// 方向约定：x 向右，y 向上，z 向后（正前是 -z）。
//   x = d*sin(az)*cos(el)，y = d*sin(el)，z = -d*cos(az)*cos(el)
//   方位角 0 = 正前，正数向右；仰角正数向上。

import AVFoundation
import CoreAudio
import CoreMotion
import Darwin
import Foundation

// MARK: - 帮助

let usage = """
probe — macOS 空间音频试听 ＋ AirPods 头部姿态探针

用法
  ./probe [选项]

音源
  -f, --file PATH          播放这个音频文件（wav/mp3/m4a/aiff/caf 等，循环播放）
                           不给就是内置测试信号
      --signal KIND        内置信号：noise（默认，白噪过低通）、white、sine
      --freq HZ            正弦频率，默认 440
      --gain F             输出音量 0..2，默认 1

位置
      --azimuth DEG        起始方位角，0 = 正前，正数向右，默认 0
      --elevation DEG      起始仰角，正数向上，默认 0
      --distance M         声源距离，米，默认 1.0
      --sweep DEG_PER_SEC  方位扫描速度，默认 0（关）

渲染
      --algo NAME          auto（默认）| hrtfHQ | hrtf | spherical | equalpower
                           | soundfield | stereo
                           auto：苹果的自适应渲染，耳机输出下走空间音频那套 HRTF，
                           是这里最接近「苹果的空间音频定位」的选项
                           hrtfHQ：固定的高质量通用 HRTF，和 Chrome 的 HRTF 同性质，
                           适合拿来隔离「苹果自适应」和「通用 HRTF」的差别
      --output-type KIND   headphones（默认）| auto | builtin | external
      --source-mode MODE   point（默认）| spatialize | bypass | ambience
                           point：整条输入总线当一个点声源（立体声也并成一点）
                           spatialize：只空间化单声道输入，多声道直接旁路
                           bypass：不空间化，直通
      --reverb F           混响干湿比 0..1，默认 0

头部追踪（默认关闭，打开会触发「运动与健身」授权）
      --head-tracking MODE off（默认）| os | motion
                           os：让 macOS 自己按 AirPods 头部姿态转 listener
                               （AVAudioEnvironmentNode.listenerHeadTrackingEnabled，需 macOS 15+）
                           motion：程序自己读 AirPods 姿态
                               （CMHeadphoneMotionManager，需 macOS 14+）
                               listener 跟着转，同时可以按 --pose 把姿态送出去
      --yaw-sign N         头动 yaw 的符号 1 或 -1，默认 1
      --pitch-sign N       同上，pitch
      --roll-sign N        同上，roll

头部姿态输出（默认关闭，需要 --head-tracking motion 或 --sim-motion）
      --pose MODE          off（默认）| stdout | native | ws
                           stdout：每行一个 JSON，写到标准输出（NDJSON）
                           native：按 Chrome Native Messaging 的帧格式写标准输出
                                   （4 字节小端长度 + JSON），供扩展 connectNative 读
                           ws：起一个只监听 127.0.0.1 的 WebSocket 服务端，
                               每帧姿态一条文本消息（负载同 stdout 的一行，带结尾换行）
                           三个出口走同一条发送路径：一个样本到达就发一帧，不等 tick
      --pose-rate HZ       发送间隔下限，也就是节流上限；0 = 不限速（默认）
                           只有给了上限才会丢样本：两帧间隔不足 1/HZ 时，
                           新样本直接丢掉（不排队、不延后），下一帧用下一个样本
      --predict F          按样本的 rotationRate 做角速度短时预测，系数，默认 1.0
                           0 表示关闭。姿态从样本时刻外推到「现在」再发，
                           外推量 Δt 上限 50 ms：样本停了就不再往前飘
      --port N             --pose ws 的监听端口，默认 8765

合成运动（完全不碰 CoreMotion，没有 AirPods 也能量整条链路的延迟）
      --sim-motion         用解析轨迹当姿态源：绕设备 y 轴的正弦扫动，幅度 30°、
                           频率 0.5 Hz。样本走和真实样本完全相同的处理与发送路径，
                           所以「采样 → 发送」这一段可以照常量；消费侧拿帧里的 q 与 pt
                           就能算出同一时刻的真值（yaw/pitch/roll 是相对第一条样本的，
                           不能这样核对），用来量预测误差
      --sim-hz HZ          合成样本频率，默认 25
      --sim-age MS         合成样本的年龄：样本时刻取现在减去这么多毫秒，默认 0
                           用来复现 AirPods 从采样到送达的那一段滞后
      --no-audio           不出声、不做空间化、不读键盘，只跑姿态输出
                           （Chrome 启动的 native host 用这个）

其他
  -h, --help               打印本帮助

启动方式（按参数自动判定）
  第一个参数是 chrome-extension://…：这是 Chrome 拉起 native host 时传的调用方 origin，
      自动进入 host 模式，等价于 --no-audio --head-tracking motion --pose native --pose-rate 30。
      origin 后面另写的选项会盖过这组默认值。别的位置出现的 origin 只被忽略。
  没有任何参数，并且是被当作应用打开的（访达里双击，或 open build/WhitedSepulchreProbe.app）：
      进入前台授权：开一个小窗口，请求一次「运动与健身」授权，出了结果（或等满 120 秒）
      就显示出来，30 秒后自己退出。不常驻。
      进程的退出码：0 已授权，10 已拒绝，11 受系统限制，12 等到期限仍没有结果。
  没有任何参数、没有终端、父进程是 launchd，又不是被当作应用打开的（例如脚本把它完全放到
      后台后自己退出）：不请求授权，也不出声，以退出码 2 结束。
  其余：按上面的选项运行。在终端里不带参数运行仍然是试听。

运行中按键（--no-audio 时只有 t / r / q 有用）
  1 2 3 4 5   方位切到 左60° 左30° 正前 右30° 右60°
  , .         方位角 -5 / +5 度
  - =         仰角 -5 / +5 度
  a           循环切换渲染算法
  s           开关方位扫描（--sweep 为 0 时按 s 用 30 度/秒）
  t           开关头部追踪（用启动时 --head-tracking 选的模式）
  r           头动参考归零，位置回到起始值
  ?           再打印一次按键说明
  q Esc       退出（Ctrl-C 同）

姿态输出格式（--pose stdout）
  每行一个 JSON 对象，前六个字段的语义固定：
    seq    自姿态流启动以来的采样序号，从 1 开始（节流丢掉的样本也会占号，所以会跳号）
    t      这一帧对应的秒数，自姿态流启动起算。开了预测时是「预测到的那个时刻」，
           不是样本自己的时刻；关预测时等于样本时刻
    q      [w, x, y, z] 姿态四元数（耳机设备坐标系，未归零；开了预测时是外推后的值）
    yaw    相对归零参考的 yaw，度，已按 --yaw-sign 取号（跟着 q 走）
    pitch  同上，pitch
    roll   同上，roll
  角度为零表示「和按 r（或第一条采样）时的朝向相同」。开了预测时报出的是「现在」的朝向，
  所以转头过程中刚按 r 不会立刻归零，头停住后才收敛到 0。日志一律写标准错误，不混进这条流。

  追加的可选字段（消费方可以不读，旧消费方能直接忽略）：
    rate   [ωx, ωy, ωz] 样本的角速度，rad/s，设备坐标系，未经外推
    st     这一帧所用的样本时刻，秒，与 t 同一时钟基
    pt     与 t 是同一时刻，精度到微秒（t 只到毫秒，量延迟不够细）
    sent   这一帧开始写出去的瞬间，秒，与 t 同一时钟基
           st / pt / sent 给测延迟用：sent − st 是「采样 → 发出」的等待，
           pt − st 是外推量，客户端用 pt 而不是 t 算时间差
  例：{"seq":37,"t":0.481,"q":[0.999500,0.001200,0.030100,0.004400],"yaw":3.21,"pitch":-1.04,"roll":0.42,"rate":[0.031,-1.204,0.008],"st":0.461233,"pt":0.481512,"sent":0.481515}

姿态输出格式（--pose native，Chrome Native Messaging）
  host → Chrome：每条消息 = 4 字节小端无符号长度 + JSON（UTF-8）。有两种帧：
    姿态帧：上面同样的字段
    状态帧：{"type":"status","v":1,"source":"motion","auth":"notDetermined",
             "available":true,"headphones":null,"error":null}
      source      motion（AirPods）| sim（合成轨迹）
      auth        authorized | denied | restricted | notDetermined | notRequired | unknown
      available   CMHeadphoneMotionManager.isDeviceMotionAvailable
      headphones  耳机的运动数据通道是否连着；还不知道时是 null
      error       取姿态时系统给的最近一次错误文本（最长 200 字符），没有就是 null
    启动后、发出任何姿态帧之前先发一帧状态；之后只在某个字段变了时再发一帧。
    合成源启动时的状态是 auth=notRequired、available=true、headphones=true。
  Chrome → host：同样的帧格式，认下面几种命令
    {"cmd":"zero"}                     把当前朝向设为参考（等同按 r）
    {"cmd":"stop"}                     让本进程退出
    {"cmd":"set","yawSign":-1}         改 yaw 符号，pitchSign / rollSign 同理
    {"cmd":"sim-status","auth":"denied"}
                                       只在 --sim-motion 下可用，测试用：改合成源报告的状态，
                                       可给 auth / available / headphones / error，没给的不变。
                                       没有授权、数据不可用或耳机断开时合成源停发姿态帧，
                                       状态恢复后接着发
  未知命令回一条 {"type":"error","message":"..."}。Chrome 那边的清单字段、放哪个目录，
  见 README.md 的「和扩展对接（Native Messaging）」一节。

姿态输出格式（--pose ws）
  ws://127.0.0.1:端口/ 上跑一个 WebSocket 服务端，只监听回环地址，同时连几个客户端都行。
  每帧姿态发一条文本消息，负载就是 stdout 那一行（结尾带换行，所以把收到的消息按顺序拼起来
  也是一份合法 NDJSON）。客户端可以发 ping（会收到 pong）和 close；服务端不处理客户端的数据帧。
  例：./probe --no-audio --head-tracking motion --pose ws --port 8765
      然后用任意 WebSocket 客户端连 ws://127.0.0.1:8765/ 收 JSON 行。详见 README.md。
"""

let keyHelp = """
按键
  1 2 3 4 5   方位切到 左60° 左30° 正前 右30° 右60°
  , .         方位角 -5 / +5 度
  - =         仰角 -5 / +5 度
  a           循环切换渲染算法
  s           开关方位扫描
  t           开关头部追踪
  r           头动参考归零，位置回到起始值
  ?           打印本说明
  q Esc       退出（Ctrl-C 同）
"""

// MARK: - 打印
//
// stdout 留给姿态流（--pose stdout / native）；日志与状态一律走标准错误。

func warn(_ s: String) { FileHandle.standardError.write(Data(("probe: " + s + "\n").utf8)) }
func note(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }

func fclamp(_ v: Float, _ lo: Float, _ hi: Float) -> Float { min(max(v, lo), hi) }

func wrap180(_ v: Float) -> Float {
    var x = (v + 180).truncatingRemainder(dividingBy: 360)
    if x < 0 { x += 360 }
    return x - 180
}

// MARK: - 选项

struct Options {
    var file: String? = nil
    var signal: String = "noise"
    var freq: Double = 440
    var azimuth: Float = 0
    var elevation: Float = 0
    var distance: Float = 1.0
    var algo: String = "auto"
    var outputType: String = "headphones"
    var sourceMode: String = "point"
    var reverb: Float = 0
    var gain: Float = 1.0
    var headTracking: String = "off"
    var yawSign: Float = 1
    var pitchSign: Float = 1
    var rollSign: Float = 1
    var sweep: Float = 0
    var pose: String = "off"
    /// 发送间隔下限（节流上限）；0 = 不限速
    var poseRate: Double = 0
    /// 角速度预测系数；0 = 关
    var predict: Double = 1.0
    var simMotion = false
    var simHz: Double = 25
    var simAgeMs: Double = 0
    var port: Int = 8765
    var noAudio = false
}

let algorithmTable: [(name: String, value: AVAudio3DMixingRenderingAlgorithm)] = [
    ("auto", .auto),
    ("hrtfHQ", .HRTFHQ),
    ("hrtf", .HRTF),
    ("spherical", .sphericalHead),
    ("equalpower", .equalPowerPanning),
    ("soundfield", .soundField),
    ("stereo", .stereoPassThrough),
]

func algorithmName(_ value: AVAudio3DMixingRenderingAlgorithm) -> String {
    algorithmTable.first { $0.value == value }?.name ?? "raw(\(value.rawValue))"
}

func outputType(named name: String) -> AVAudioEnvironmentOutputType? {
    switch name {
    case "auto": return .auto
    case "headphones": return .headphones
    case "builtin": return .builtInSpeakers
    case "external": return .externalSpeakers
    default: return nil
    }
}

func sourceMode(named name: String) -> AVAudio3DMixingSourceMode? {
    switch name {
    case "point": return .pointSource
    case "spatialize": return .spatializeIfMono
    case "bypass": return .bypass
    case "ambience": return .ambienceBed
    default: return nil
    }
}

func parseFloat(_ key: String, _ text: String) -> Float {
    // nan / inf 也能被 Float(...) 解析出来，但后面 fclamp 夹不住（min/max 遇 NaN 原样返回），
    // 会一路走到 DispatchSourceTimer 或四元数里。这类输入按非法处理。
    guard let v = Float(text), v.isFinite else {
        warn("\(key) 需要一个有限数字，收到 \(text)")
        exit(2)
    }
    return v
}

func parseArguments(_ argv: [String]) -> Options {
    var o = Options()
    var i = 0
    func next(_ key: String) -> String {
        i += 1
        guard i < argv.count else {
            warn("\(key) 后面缺少值")
            exit(2)
        }
        return argv[i]
    }
    while i < argv.count {
        let raw = argv[i]
        if !raw.hasPrefix("-") {
            warn("多出来的参数 \(raw)（用 -h 看用法）")
            exit(2)
        }
        var key = raw
        var inline: String? = nil
        if raw.hasPrefix("--"), let eq = raw.firstIndex(of: "=") {
            key = String(raw[raw.startIndex..<eq])
            inline = String(raw[raw.index(after: eq)...])
        }
        func value() -> String { inline ?? next(key) }
        switch key {
        case "-h", "--help":
            print(usage)
            exit(0)
        case "-f", "--file": o.file = value()
        case "--signal": o.signal = value()
        case "--freq": o.freq = Double(parseFloat(key, value()))
        case "--azimuth": o.azimuth = wrap180(parseFloat(key, value()))
        case "--elevation": o.elevation = fclamp(parseFloat(key, value()), -90, 90)
        case "--distance": o.distance = max(0.01, parseFloat(key, value()))
        case "--algo":
            let name = value()
            guard algorithmTable.contains(where: { $0.name == name }) else {
                warn("未知算法 \(name)，可选：\(algorithmTable.map { $0.name }.joined(separator: " "))")
                exit(2)
            }
            o.algo = name
        case "--output-type":
            let name = value()
            guard outputType(named: name) != nil else {
                warn("未知输出类型 \(name)，可选：auto headphones builtin external")
                exit(2)
            }
            o.outputType = name
        case "--source-mode":
            let name = value()
            guard sourceMode(named: name) != nil else {
                warn("未知 source-mode \(name)，可选：point spatialize bypass ambience")
                exit(2)
            }
            o.sourceMode = name
        case "--reverb": o.reverb = fclamp(parseFloat(key, value()), 0, 1)
        case "--gain": o.gain = fclamp(parseFloat(key, value()), 0, 2)
        case "--head-tracking":
            let name = value()
            guard ["off", "os", "motion"].contains(name) else {
                warn("未知 head-tracking \(name)，可选：off os motion")
                exit(2)
            }
            o.headTracking = name
        case "--yaw-sign": o.yawSign = parseFloat(key, value()) < 0 ? -1 : 1
        case "--pitch-sign": o.pitchSign = parseFloat(key, value()) < 0 ? -1 : 1
        case "--roll-sign": o.rollSign = parseFloat(key, value()) < 0 ? -1 : 1
        case "--sweep": o.sweep = parseFloat(key, value())
        case "--pose":
            let name = value()
            guard ["off", "stdout", "native", "ws"].contains(name) else {
                warn("未知 pose \(name)，可选：off stdout native ws")
                exit(2)
            }
            o.pose = name
        case "--pose-rate": o.poseRate = Double(fclamp(parseFloat(key, value()), 0, 200))
        case "--predict": o.predict = Double(fclamp(parseFloat(key, value()), 0, 3))
        case "--sim-motion": o.simMotion = true
        case "--sim-hz": o.simHz = Double(fclamp(parseFloat(key, value()), 1, 200))
        case "--sim-age": o.simAgeMs = Double(fclamp(parseFloat(key, value()), 0, 500))
        case "--port":
            let text = value()
            guard let p = Int(text), (1...65535).contains(p) else {
                warn("--port 需要 1..65535 的整数，收到 \(text)")
                exit(2)
            }
            o.port = p
        case "--no-audio": o.noAudio = true
        default:
            warn("未知选项 \(raw)（用 -h 看用法）")
            exit(2)
        }
        i += 1
    }
    if o.simMotion && o.headTracking == "motion" {
        warn("--sim-motion 已经给了合成姿态源，--head-tracking motion 被忽略（不会碰 CoreMotion）")
        o.headTracking = "off"
    }
    let hasPoseSource = o.headTracking == "motion" || o.simMotion
    if o.pose != "off" && !hasPoseSource {
        warn("--pose 需要姿态源：--head-tracking motion（AirPods）或 --sim-motion（合成轨迹）")
        exit(2)
    }
    if o.noAudio && !hasPoseSource {
        warn("--no-audio 只跑姿态输出，需要 --head-tracking motion（或 --sim-motion）配 --pose stdout|native|ws")
        exit(2)
    }
    return o
}

// MARK: - 内置信号

/// 固定种子的 xorshift，保证每次运行噪声一致
struct Noise {
    var s: UInt32 = 0x1234_5678
    mutating func next() -> Float {
        s ^= s << 13
        s ^= s >> 17
        s ^= s << 5
        return Float(Int32(bitPattern: s)) / Float(Int32.max)
    }
}

func makeSignal(device: AVAudioFormat, kind: String, freq: Double) -> (AVAudioPCMBuffer, String) {
    let seconds = 10.0
    let frames = AVAudioFrameCount(device.sampleRate * seconds)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: device, frameCapacity: frames) else {
        warn("无法分配内置信号缓冲")
        exit(3)
    }
    buffer.frameLength = frames
    guard let channel = buffer.floatChannelData?[0] else {
        warn("内置信号缓冲不是 float 格式")
        exit(3)
    }
    let n = Int(frames)
    let sr = device.sampleRate
    switch kind {
    case "sine":
        // 取整周期数，循环接缝处不跳变
        let cycles = max(1.0, (freq * seconds).rounded())
        let f = cycles / seconds
        for i in 0..<n {
            channel[i] = Float(sin(2 * Double.pi * f * Double(i) / sr)) * 0.3
        }
        return (buffer, String(format: "内置正弦 %.1f Hz", f))
    default:
        var rng = Noise()
        var state: Float = 0
        var peak: Float = 0
        // noise：一阶低通，压掉最刺耳的高频；white：原始白噪
        let a: Float = kind == "white" ? 1.0 : 0.6
        for i in 0..<n {
            let w = rng.next()
            state += a * (w - state)
            channel[i] = state
            peak = max(peak, abs(state))
        }
        let scale: Float = peak > 0 ? 0.3 / peak : 0
        // 首尾 8 ms 淡入淡出，压掉循环点的咔哒
        let ramp = min(n / 8, Int(sr * 0.008))
        for i in 0..<n {
            var g: Float = 1
            if i < ramp { g = Float(i) / Float(ramp) }
            if i >= n - ramp { g = Float(n - i) / Float(ramp) }
            channel[i] *= scale * g
        }
        let label = kind == "white" ? "内置白噪（10 秒循环）" : "内置低通白噪（10 秒循环）"
        return (buffer, label)
    }
}

// MARK: - 默认输出设备

func defaultOutputDeviceName() -> String? {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var deviceAddress = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var device = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(system, &deviceAddress, 0, nil, &size, &device) == noErr,
          device != kAudioObjectUnknown
    else { return nil }

    var nameAddress = AudioObjectPropertyAddress(
        mSelector: kAudioObjectPropertyName,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var name: CFString = "" as CFString
    var nameSize = UInt32(MemoryLayout<CFString>.size)
    let status = withUnsafeMutablePointer(to: &name) { pointer in
        AudioObjectGetPropertyData(device, &nameAddress, 0, nil, &nameSize, pointer)
    }
    guard status == noErr else { return nil }
    return name as String
}

// MARK: - AirPods 头动

typealias Quat = (w: Double, x: Double, y: Double, z: Double)

func quatConjugate(_ q: Quat) -> Quat { (q.w, -q.x, -q.y, -q.z) }

func quatMultiply(_ a: Quat, _ b: Quat) -> Quat {
    (a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
     a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
     a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
     a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w)
}

/// 从「当前姿态相对参考姿态」的旋转里取 yaw/pitch/roll（度）。
///
/// 假设 AirPods 设备坐标系里「脸朝前」是 -z（和 iOS 上屏幕朝用户同一个约定）。
/// 苹果没有公开 AirPods 的轴向约定，所以三个角都留了符号开关：
/// 方向反了就用 --yaw-sign -1 之类改。
/// yaw 用 AVAudio3DAngularOrientation 的约定：向右转为正。
func relativeAngles(_ q: Quat, reference r: Quat) -> (yaw: Double, pitch: Double, roll: Double) {
    let (w, x, y, z) = quatMultiply(quatConjugate(r), q)
    let m12 = 2 * (x * y - z * w), m13 = 2 * (x * z + y * w)
    let m22 = 1 - 2 * (x * x + z * z), m23 = 2 * (y * z - x * w)
    let m32 = 2 * (y * z + x * w), m33 = 1 - 2 * (x * x + y * y)
    // 设备系的「前方」(0,0,-1) 与「上方」(0,1,0) 映到参考系
    let fx = -m13, fy = -m23, fz = -m33
    let ux = m12, uy = m22
    _ = m32
    let toDeg = 180.0 / Double.pi
    let yaw = atan2(fx, -fz) * toDeg
    let pitch = asin(min(1, max(-1, fy))) * toDeg
    let roll = atan2(-ux, uy) * toDeg
    return (yaw, pitch, roll)
}

// MARK: - 姿态预测用的四元数工具

/// 从旋转向量（方向 × 角，rad）构造四元数
func quatFromRotationVector(_ v: Quat) -> Quat {
    let angle = (v.x * v.x + v.y * v.y + v.z * v.z).squareRoot()
    guard angle > 1e-12 else { return (1, 0, 0, 0) }
    let s = sin(angle / 2) / angle
    return (cos(angle / 2), v.x * s, v.y * s, v.z * s)
}

/// 把姿态按机身角速度外推 dt 秒。角速度在设备坐标系里，所以右乘。
func quatAdvance(_ q: Quat, rate: (x: Double, y: Double, z: Double), dt: Double) -> Quat {
    guard dt > 0 else { return q }
    return quatMultiply(q, quatFromRotationVector((0, rate.x * dt, rate.y * dt, rate.z * dt)))
}

/// 一条原始运动样本，时间戳是绝对单调时钟（秒，ProcessInfo.systemUptime 的基）
struct MotionSample {
    var timestamp: Double
    var quaternion: Quat
    /// 机身角速度，rad/s
    var rotationRate: (x: Double, y: Double, z: Double)
}

// MARK: - 姿态流

/// 姿态流的核心：参考系、序号、预测、节流、发送。
///
/// 真实样本（HeadTracker）和合成样本（SimMotionSource）都只调 `ingest`，
/// 出口只有一个 `send`，所以 stdout / native / ws 三个出口与两种源共用同一条路径。
/// `ingest` 跑在样本源自己的串行队列上，不在主的轮询循环里 —— 这是「样本到了就发」
/// 的全部含义：主循环那 100 ms（或 50 ms）的 poll 不再参与发送时刻。
final class PoseStream: @unchecked Sendable {
    struct Frame {
        var sequence: Int
        /// 这一帧对应的时刻（开了预测就是预测到的时刻）
        var seconds: Double
        var quaternion: Quat
        var yaw: Double
        var pitch: Double
        var roll: Double
        var rotationRate: (x: Double, y: Double, z: Double)
        /// 这一帧所用样本的时刻
        var sampleSeconds: Double
        /// 这一帧开始写出去的瞬间
        var sentSeconds: Double
    }

    /// 外推量上限：样本再旧也不往前推超过这么多秒
    static let maxPredictionAge = 0.05

    private let lock = NSLock()
    private let sink: PoseSink?
    private let predict: Double
    /// 0 表示不限速
    private let minimumInterval: Double
    private var yawSign: Double
    private var pitchSign: Double
    private var rollSign: Double
    /// 流时钟原点（绝对单调时钟）
    private let startUptime: Double
    private var reference: Quat? = nil
    private var sequence = 0
    private var current: Frame? = nil
    private var lastSendUptime = -Double.infinity
    private var sentFrames = 0
    private var closed = false
    private var sendFailed = false
    /// 每个样本算完之后在样本队列上回调一次；音频模式用它把 listener 跟上样本节奏，
    /// 不受节流和主循环那 100 ms 影响
    private var frameObserver: ((Frame) -> Void)? = nil

    init(opts: Options, sink: PoseSink?) {
        self.sink = sink
        self.predict = opts.predict
        self.minimumInterval = opts.poseRate > 0 ? 1 / opts.poseRate : 0
        self.yawSign = Double(opts.yawSign)
        self.pitchSign = Double(opts.pitchSign)
        self.rollSign = Double(opts.rollSign)
        // 合成源的样本天生「早 age 毫秒」，把流时钟原点一起往前挪，
        // 这样第一个样本的时刻是 0 而不是负数；真实样本不受影响
        let age = opts.simMotion ? opts.simAgeMs / 1000 : 0
        self.startUptime = ProcessInfo.processInfo.systemUptime - age
    }

    /// 绝对单调时钟 → 流时钟（秒）
    func seconds(atUptime up: Double) -> Double { up - startUptime }

    /// 收一条样本：预测、算角度、按节流上限决定发不发。可以在任意线程调。
    func ingest(_ sample: MotionSample) {
        let now = ProcessInfo.processInfo.systemUptime
        lock.lock()
        if reference == nil {
            reference = sample.quaternion
        }
        guard let ref = reference else {
            lock.unlock()
            return
        }
        let age = now - sample.timestamp
        // 上限加在最终外推量上，--predict 大于 1 也一样不会推过 50 ms
        let dt = min(max(age, 0) * predict, PoseStream.maxPredictionAge)
        let q = quatAdvance(sample.quaternion, rate: sample.rotationRate, dt: dt)
        let angles = relativeAngles(q, reference: ref)
        let sampleSeconds = seconds(atUptime: sample.timestamp)
        sequence += 1
        let frame = Frame(sequence: sequence,
                          seconds: sampleSeconds + dt,
                          quaternion: q,
                          yaw: angles.yaw * yawSign,
                          pitch: angles.pitch * pitchSign,
                          roll: angles.roll * rollSign,
                          rotationRate: sample.rotationRate,
                          sampleSeconds: sampleSeconds,
                          sentSeconds: 0)
        current = frame
        let observer = frameObserver
        // 节流：间隔不足就丢掉这一帧，不排队、不延后
        let sending = !closed && sink != nil
            && (minimumInterval == 0 || now - lastSendUptime >= minimumInterval)
        if sending {
            lastSendUptime = now
            sentFrames += 1
        }
        lock.unlock()

        observer?(frame)
        guard sending else { return }

        var outgoing = frame
        outgoing.sentSeconds = seconds(atUptime: ProcessInfo.processInfo.systemUptime)
        if let ok = sink?.send(outgoing), !ok {
            lock.lock()
            closed = true
            sendFailed = true
            lock.unlock()
        }
    }

    /// 最近一帧（给状态行和 listener 用）；还没有样本时返回 nil
    func pose() -> Frame? {
        lock.lock(); defer { lock.unlock() }
        return current
    }

    /// 每收一个样本回调一次（在样本队列上）。传 nil 取消。
    func setFrameObserver(_ observer: ((Frame) -> Void)?) {
        lock.lock()
        frameObserver = observer
        lock.unlock()
    }

    /// 改三个角的符号（Chrome 的 set 命令用），改完调用方会再 zero()
    func updateSigns(yaw: Float, pitch: Float, roll: Float) {
        lock.lock()
        yawSign = Double(yaw)
        pitchSign = Double(pitch)
        rollSign = Double(roll)
        lock.unlock()
    }

    /// 把下一条样本当作「正前方」参考
    func zero() {
        lock.lock()
        reference = nil
        lock.unlock()
    }

    /// 已发出的帧数（节流丢掉的不算）
    var sentCount: Int {
        lock.lock(); defer { lock.unlock() }
        return sentFrames
    }

    /// 下游写不进去了（stdout 关了）；主循环读它决定要不要退出
    var sendFailedOut: Bool {
        lock.lock(); defer { lock.unlock() }
        return sendFailed
    }
}

/// AirPods 姿态源：只负责把 CMDeviceMotion 变成 MotionSample。构造它就等于用了 CoreMotion，
/// 所以合成模式绝不能走到这里。
final class HeadTracker: NSObject, CMHeadphoneMotionManagerDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var lastError: String? = nil
    /// 耳机的运动数据通道是否连着；还没有任何消息时为 nil
    private var connected: Bool? = nil
    private let stream: PoseStream
    private let manager = CMHeadphoneMotionManager()
    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.name = "probe.headmotion"
        q.maxConcurrentOperationCount = 1
        return q
    }()

    init(stream: PoseStream) {
        self.stream = stream
        super.init()
        // 连上与断开的回调跟着姿态更新走，在同一个队列上送达
        manager.delegate = self
    }

    static func authorizationText() -> String {
        switch motionAuthState() {
        case .authorized: return "已授权"
        case .denied: return "已拒绝"
        case .restricted: return "受限"
        case .notDetermined: return "尚未决定"
        case .notRequired, .unknown: return "未知"
        }
    }

    func start() {
        // 串行队列，样本按到达顺序进 ingest
        manager.startDeviceMotionUpdates(to: queue) { [weak self] motion, error in
            guard let self else { return }
            if let error {
                self.lock.lock()
                self.lastError = error.localizedDescription
                self.lock.unlock()
                return
            }
            guard let motion else { return }
            // 样本到了，上一次的错误已经过去。headphones 不在这里改：它只跟着系统的连上、断开通知走
            self.lock.lock()
            self.lastError = nil
            self.lock.unlock()
            let q = motion.attitude.quaternion
            let r = motion.rotationRate
            self.stream.ingest(MotionSample(timestamp: motion.timestamp,
                                            quaternion: (q.w, q.x, q.y, q.z),
                                            rotationRate: (r.x, r.y, r.z)))
        }
    }

    func stop() { manager.stopDeviceMotionUpdates() }

    func headphoneMotionManagerDidConnect(_ manager: CMHeadphoneMotionManager) {
        lock.lock()
        connected = true
        lock.unlock()
    }

    func headphoneMotionManagerDidDisconnect(_ manager: CMHeadphoneMotionManager) {
        lock.lock()
        connected = false
        lock.unlock()
    }

    var errorText: String? {
        lock.lock(); defer { lock.unlock() }
        return lastError
    }

    /// 状态帧的内容。只读授权状态，不请求授权。
    func status() -> HostStatus {
        lock.lock()
        let error = lastError
        let headphones = connected
        lock.unlock()
        return HostStatus(source: .motion, auth: motionAuthState(),
                          available: manager.isDeviceMotionAvailable,
                          headphones: headphones, error: error)
    }
}

/// 合成姿态源：解析轨迹，完全不碰 CoreMotion。
///
///   θ(t) = −A·sin(2π f t)   绕设备 +y 轴，A = 30°，f = 0.5 Hz
///   q(t) = (cos θ/2, 0, sin θ/2, 0)
///   ω(t) = (0, θ′(t), 0)，θ′(t) = −A·2πf·cos(2π f t)
///
/// t 是流时钟（秒），也就是帧里的 t / st，所以消费方拿到帧就能算同一时刻的真值。
/// 样本时刻还可以往前挪 `age` 毫秒，用来复现 AirPods 从采样到送达的滞后。
final class SimMotionSource: @unchecked Sendable {
    static let amplitude = 30.0 * Double.pi / 180
    static let frequency = 0.5

    private let stream: PoseStream
    private let hz: Double
    private let ageSeconds: Double
    private let queue = DispatchQueue(label: "probe.sim.motion")
    private var timer: DispatchSourceTimer? = nil

    init(stream: PoseStream, hz: Double, ageMs: Double) {
        self.stream = stream
        self.hz = hz
        self.ageSeconds = ageMs / 1000
    }

    func start() {
        guard timer == nil else { return }
        let interval = 1 / hz
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + interval, repeating: interval, leeway: .microseconds(200))
        timer.setEventHandler { [weak self] in self?.tick() }
        timer.resume()
        self.timer = timer
    }

    /// 返回时不会再有样本送出：正在跑的那一次 tick 先让它跑完。不能在样本队列上调用。
    func stop() {
        timer?.cancel()
        timer = nil
        queue.sync {}
    }

    private func tick() {
        let sampleUptime = ProcessInfo.processInfo.systemUptime - ageSeconds
        let t = stream.seconds(atUptime: sampleUptime)
        let phase = 2 * Double.pi * SimMotionSource.frequency * t
        let theta = -SimMotionSource.amplitude * sin(phase)
        let omega = -SimMotionSource.amplitude * 2 * Double.pi * SimMotionSource.frequency * cos(phase)
        stream.ingest(MotionSample(timestamp: sampleUptime,
                                   quaternion: (cos(theta / 2), 0, sin(theta / 2), 0),
                                   rotationRate: (0, omega, 0)))
    }
}

// MARK: - 姿态出口

/// stdout 一行一个 JSON，Chrome Native Messaging 的帧，或交给 WebSocket 服务端广播
final class PoseSink {
    enum Kind { case ndjson, native, ws }
    let kind: Kind
    /// ws 模式下的广播出口；强引用在 Probe 那边，这里只弱引用
    weak var server: WebSocketServer? = nil
    /// 姿态帧来自样本源的线程，命令回包来自主线程，写 stdout 时要串起来
    private let writeLock = NSLock()

    init(kind: Kind) { self.kind = kind }

    /// 手写这几个字段，避免 JSONSerialization 把 0.481 打成 0.48099999999999998
    private static func line(_ frame: PoseStream.Frame) -> String {
        func f(_ v: Double) -> Double { v.isFinite ? v : 0 }
        let q = frame.quaternion
        let r = frame.rotationRate
        return String(format: "{\"seq\":%d,\"t\":%.3f,\"q\":[%.6f,%.6f,%.6f,%.6f],"
                      + "\"yaw\":%.2f,\"pitch\":%.2f,\"roll\":%.2f,"
                      + "\"rate\":[%.3f,%.3f,%.3f],\"st\":%.6f,\"pt\":%.6f,\"sent\":%.6f}",
                      frame.sequence, f(frame.seconds), f(q.w), f(q.x), f(q.y), f(q.z),
                      f(frame.yaw), f(frame.pitch), f(frame.roll),
                      f(r.x), f(r.y), f(r.z), f(frame.sampleSeconds), f(frame.seconds),
                      f(frame.sentSeconds))
    }

    /// 返回 false 表示下游已经断了（stdout 关闭）
    @discardableResult
    func send(_ frame: PoseStream.Frame) -> Bool {
        let text = PoseSink.line(frame)
        switch kind {
        case .ndjson:
            return writeAll([UInt8](Data(text.utf8)) + [0x0a])
        case .native:
            return writeAll(PoseSink.nativeFrame(text))
        case .ws:
            // 一行一条 JSON（带结尾换行），和 stdout 那条流逐字节相同
            server?.broadcast(text + "\n")
            return true
        }
    }

    @discardableResult
    func sendRaw(_ object: [String: Any]) -> Bool {
        guard let json = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: json, encoding: .utf8)
        else { return true }
        return sendJSON(text)
    }

    /// 把一段已经是 JSON 的文本按 Native Messaging 的帧写出去（状态帧用）
    func sendJSON(_ text: String) -> Bool {
        writeAll(PoseSink.nativeFrame(text))
    }

    /// Chrome Native Messaging 的帧：4 字节小端长度 + UTF-8 JSON
    private static func nativeFrame(_ text: String) -> [UInt8] {
        let json = [UInt8](Data(text.utf8))
        var frame = [UInt8]()
        var length = UInt32(json.count).littleEndian
        withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
        frame.append(contentsOf: json)
        return frame
    }

    private func writeAll(_ bytes: [UInt8]) -> Bool {
        writeLock.lock()
        defer { writeLock.unlock() }
        var offset = 0
        while offset < bytes.count {
            let written = bytes.withUnsafeBufferPointer {
                write(STDOUT_FILENO, $0.baseAddress! + offset, bytes.count - offset)
            }
            if written <= 0 {
                if errno == EINTR { continue }
                return false
            }
            offset += written
        }
        return true
    }
}

/// Chrome → host 的帧读取（--pose native）
final class HostCommandReader {
    private var buffer: [UInt8] = []
    private(set) var closed = false

    /// 每次调用只读一次，避免阻塞；外层轮询会继续进来（Chrome 的命令都很小）
    func readAvailable() -> [[String: Any]] {
        var chunk = [UInt8](repeating: 0, count: 8192)
        let n = read(STDIN_FILENO, &chunk, chunk.count)
        if n > 0 {
            buffer.append(contentsOf: chunk[0..<n])
        } else if n == 0 {
            closed = true
        }
        var messages: [[String: Any]] = []
        while buffer.count >= 4 {
            let length = Int(buffer[0]) | (Int(buffer[1]) << 8) | (Int(buffer[2]) << 16) | (Int(buffer[3]) << 24)
            guard length >= 0, length <= 1_048_576 else {
                buffer.removeAll()
                break
            }
            if buffer.count < 4 + length { break }
            let payload = Array(buffer[4..<(4 + length)])
            buffer.removeSubrange(0..<(4 + length))
            if let object = try? JSONSerialization.jsonObject(with: Data(payload)) as? [String: Any] {
                messages.append(object)
            } else {
                messages.append(["cmd": "__malformed__"])
            }
        }
        return messages
    }
}

// MARK: - 主体

enum HeadMode: String { case off, os, motion }

final class Probe {
    let opts: Options
    // 只有出声模式才建音频图。host 模式（--no-audio）从不碰这三个对象：lazy 让它们不被构造，
    // 进程里就没有 AVAudioEngine 和 AUSpatialMixerV2，也不会因为它们加载 CoreAudio HAL、登记成蓝牙音频客户端。
    // 第一次访问在 setUpAudio（主线程），之后样本队列上的 listener 更新拿到的是已经建好的对象。
    lazy var engine = AVAudioEngine()
    lazy var player = AVAudioPlayerNode()
    lazy var env = AVAudioEnvironmentNode()

    let headMode: HeadMode
    var azimuth: Float
    var elevation: Float
    var algoIndex: Int
    var sweepRate: Float
    var sweeping = false
    var headTrackingOn = false
    var shouldQuit = false
    var sourceDescription = ""

    let stream: PoseStream
    var tracker: HeadTracker? = nil
    var sim: SimMotionSource? = nil
    var sink: PoseSink? = nil
    var wsServer: WebSocketServer? = nil
    var commandReader: HostCommandReader? = nil
    /// --pose native 时才有：状态帧的出口
    var statusReporter: StatusReporter? = nil
    /// 合成源报告的状态；只有 sim-status 命令会改它
    var simulatedStatus = HostStatus.sim
    var lastStatusCheck = -Double.infinity
    /// 两次查状态之间的最短间隔（秒）
    static let statusInterval = 0.25
    var sourceFile: AVAudioFile? = nil
    var sourceBuffer: AVAudioPCMBuffer? = nil
    var fileLooping = false
    var failureNoted = false
    /// listener 被样本推着更新的次数（音频模式的状态行会显示）
    private let listenerLock = NSLock()
    private var listenerUpdates = 0
    var yawSign: Float
    var pitchSign: Float
    var rollSign: Float

    /// 状态行与交互提示的出口：默认 stdout；姿态占 stdout 时改到 stderr
    var statusHandle = FileHandle.standardOutput
    var useAudio = true

    var savedTermios: termios? = nil
    var stdinIsTTY = false
    var stdinEOF = false
    var statusShown = ""
    var lastStatusPrinted = Date.distantPast

    init(_ opts: Options) {
        self.opts = opts
        self.azimuth = opts.azimuth
        self.elevation = opts.elevation
        self.sweepRate = opts.sweep
        self.yawSign = opts.yawSign
        self.pitchSign = opts.pitchSign
        self.rollSign = opts.rollSign
        self.headMode = HeadMode(rawValue: opts.headTracking) ?? .off
        self.algoIndex = algorithmTable.firstIndex { $0.name == opts.algo } ?? 0
        self.useAudio = !opts.noAudio
        if opts.pose != "off" {
            self.statusHandle = FileHandle.standardError
            let kind: PoseSink.Kind
            switch opts.pose {
            case "native": kind = .native
            case "ws": kind = .ws
            default: kind = .ndjson
            }
            self.sink = PoseSink(kind: kind)
        }
        self.stream = PoseStream(opts: opts, sink: self.sink)
        if opts.pose == "ws" {
            // 端口在 parseArguments 里已校验到 1..65535
            let server = WebSocketServer(port: UInt16(opts.port), log: { note($0) })
            self.wsServer = server
            self.sink?.server = server
        }
    }

    func statusPrint(_ s: String) {
        statusHandle.write(Data((s + "\n").utf8))
        if statusHandle === FileHandle.standardError { fflush(stderr) }
    }

    // MARK: 音频图

    func setUpAudio() throws {
        let deviceRate = engine.outputNode.outputFormat(forBus: 0).sampleRate
        let sampleRate = deviceRate > 0 ? deviceRate : 48000
        guard let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_Stereo) else {
            throw NSError(domain: "probe", code: 3,
                          userInfo: [NSLocalizedDescriptionKey: "拿不到立体声 channel layout"])
        }
        let outFormat = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channelLayout: layout)

        engine.attach(player)
        engine.attach(env)

        var inputFormat: AVAudioFormat
        if let path = opts.file {
            let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
            let file: AVAudioFile
            do {
                file = try AVAudioFile(forReading: url)
            } catch {
                warn("打不开音频文件 \(url.path)：\(error.localizedDescription)")
                exit(3)
            }
            inputFormat = file.processingFormat
            if inputFormat.channelCount > 2 {
                warn("只支持 1 或 2 声道的文件，这个文件有 \(inputFormat.channelCount) 声道")
                exit(3)
            }
            sourceDescription = "文件 \(url.lastPathComponent)（循环）"
            sourceFile = file
        } else {
            guard let mono = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1) else {
                throw NSError(domain: "probe", code: 3,
                              userInfo: [NSLocalizedDescriptionKey: "拿不到单声道格式"])
            }
            inputFormat = mono
            let (buffer, label) = makeSignal(device: mono, kind: opts.signal, freq: opts.freq)
            sourceDescription = label
            sourceBuffer = buffer
        }

        if let t = outputType(named: opts.outputType) { env.outputType = t }
        env.distanceAttenuationParameters.distanceAttenuationModel = .inverse
        env.distanceAttenuationParameters.referenceDistance = opts.distance
        env.distanceAttenuationParameters.rolloffFactor = 1.0
        env.reverbParameters.enable = opts.reverb > 0
        env.reverbParameters.loadFactoryReverbPreset(.mediumRoom)

        engine.connect(player, to: env, format: inputFormat)
        engine.connect(env, to: engine.mainMixerNode, format: outFormat)
        engine.mainMixerNode.outputVolume = opts.gain

        player.sourceMode = sourceMode(named: opts.sourceMode) ?? .pointSource
        player.reverbBlend = opts.reverb
        player.renderingAlgorithm = algorithmTable[algoIndex].value

        engine.prepare()
        do {
            try engine.start()
        } catch {
            warn("引擎起不来：\(error.localizedDescription)")
            exit(3)
        }

        // 连好之后才知道当前输出格式下哪些算法可用
        let applicable = env.applicableRenderingAlgorithms.map {
            algorithmName(AVAudio3DMixingRenderingAlgorithm(rawValue: $0.intValue) ?? .auto)
        }
        note("环境节点可用算法：\(applicable.joined(separator: " "))")
        if !applicable.contains(algorithmName(player.renderingAlgorithm)) {
            note("注意：\(algorithmName(player.renderingAlgorithm)) 不在可用列表里，退回 hrtfHQ")
            player.renderingAlgorithm = .HRTFHQ
            algoIndex = algorithmTable.firstIndex { $0.name == "hrtfHQ" } ?? algoIndex
        }
    }

    /// 开始播放：文件靠 completion 回调重排实现循环（scheduleFile 没有 loops 选项）
    func startSource() {
        if let file = sourceFile {
            fileLooping = true
            scheduleFileLoop(file)
        } else if let buffer = sourceBuffer {
            player.scheduleBuffer(buffer, at: nil, options: .loops, completionHandler: nil)
        }
        player.play()
    }

    private func scheduleFileLoop(_ file: AVAudioFile) {
        guard fileLooping, !shouldQuit else { return }
        player.scheduleFile(file, at: nil, completionCallbackType: .dataRendered) { [weak self] _ in
            guard let self else { return }
            self.scheduleFileLoop(file)
        }
    }

    func stopSource() {
        fileLooping = false
        player.stop()
    }

    func applyPosition() {
        let az = azimuth * Float.pi / 180
        let el = elevation * Float.pi / 180
        let d = opts.distance
        player.position = AVAudio3DPoint(x: d * sin(az) * cos(el),
                                         y: d * sin(el),
                                         z: -d * cos(az) * cos(el))
    }

    // MARK: 头部追踪与姿态

    func poseSinkText() -> String {
        switch opts.pose {
        case "native": return "Chrome Native Messaging 帧"
        case "ws": return "本地 WebSocket，每帧一条 JSON"
        default: return "stdout 每行一个 JSON"
        }
    }

    func posePacingText() -> String {
        let send = opts.poseRate > 0
            ? "每样本即发，节流上限 \(String(format: "%.0f", opts.poseRate)) Hz"
            : "每样本即发，不节流"
        let predict = opts.predict > 0
            ? String(format: "预测系数 %.2f（外推 ≤ 50 ms）", opts.predict)
            : "预测关闭"
        return "\(send)，\(predict)"
    }

    func prepareHeadTracking() {
        if opts.simMotion {
            sim = SimMotionSource(stream: stream, hz: opts.simHz, ageMs: opts.simAgeMs)
            note(String(format: "头动：合成轨迹（不碰 CoreMotion），%.0f Hz，样本年龄 %.0f ms；"
                        + "绕 y 轴 30° 正弦、0.5 Hz", opts.simHz, opts.simAgeMs))
            if sink != nil {
                note("姿态输出：\(poseSinkText())，\(posePacingText())")
            }
            return
        }
        switch headMode {
        case .off:
            note("头动：关闭")
        case .os:
            if #available(macOS 15.0, *) {
                note("头动：os 模式，按 t 打开（由 macOS 自己按耳机姿态转 listener）")
            } else {
                note("头动：os 模式需要 macOS 15 以上，这个系统不支持")
            }
        case .motion:
            tracker = HeadTracker(stream: stream)
            note("头动：motion 模式（CMHeadphoneMotionManager，授权状态 \(HeadTracker.authorizationText())），"
                 + "按 t 打开")
            if sink != nil {
                note("姿态输出：\(poseSinkText())，\(posePacingText())")
            }
        }
    }

    /// 音频模式下让 listener 跟着每个样本走。
    /// 回调在样本队列上（不是主线程）：主循环靠 poll 等 100 ms，放在那里会把 listener
    /// 也拖成 10 Hz。AVAudioEnvironmentNode 的这些属性由 AudioUnit 的参数树承载，
    /// 按「可以从任意线程写」实现；苹果没有明文承诺线程亲和性，这是本程序的一个假设。
    func installListenerObserver() {
        guard useAudio else { return }
        stream.setFrameObserver { [weak self] frame in
            guard let self else { return }
            self.env.listenerAngularOrientation = AVAudio3DAngularOrientation(
                yaw: Float(frame.yaw), pitch: Float(frame.pitch), roll: Float(frame.roll))
            self.listenerLock.lock()
            self.listenerUpdates += 1
            self.listenerLock.unlock()
        }
    }

    func clearListenerObserver() {
        stream.setFrameObserver(nil)
        if useAudio {
            env.listenerAngularOrientation = AVAudio3DAngularOrientation(yaw: 0, pitch: 0, roll: 0)
        }
    }

    func setHeadTracking(_ on: Bool) {
        if opts.simMotion {
            headTrackingOn = on
            if on {
                installListenerObserver()
                sim?.start()
                note("头动：合成轨迹开始（不碰 CoreMotion）；方向反了用 --yaw-sign -1 之类改")
            } else {
                sim?.stop()
                clearListenerObserver()
                note("头动：关闭")
            }
            return
        }
        switch headMode {
        case .off:
            note("启动时选了 --head-tracking off，头部追踪不可用；要用就重启时加 --head-tracking os 或 motion")
        case .os:
            if #available(macOS 15.0, *) {
                headTrackingOn = on
                env.isListenerHeadTrackingEnabled = on
                note(on ? "头动：os 模式已打开（系统自己转 listener）" : "头动：关闭，listener 回到正前")
            } else {
                note("头动：os 模式需要 macOS 15 以上")
            }
        case .motion:
            headTrackingOn = on
            if on {
                installListenerObserver()
                tracker?.start()
                note("头动：motion 模式已打开；转个头看姿态数值的变化，方向反了用 --yaw-sign -1 之类改")
            } else {
                tracker?.stop()
                clearListenerObserver()
                note("头动：关闭")
            }
        }
    }

    /// 下游写不进去了就记一条；--pose native 时返回 true，让调用方退出（和改前一样）
    func noteDownstreamFailure() -> Bool {
        guard stream.sendFailedOut, !failureNoted else { return false }
        failureNoted = true
        note("姿态输出通道关了（stdout 不可写），停止发送")
        return opts.pose == "native"
    }

    /// --pose native 时报告状态帧：启动时一帧，之后只在某个字段变了时再发。
    /// 返回 false 表示 stdout 写不进去了，调用方该退出。
    @discardableResult
    func reportStatus(force: Bool = false) -> Bool {
        guard let reporter = statusReporter else { return true }
        let now = ProcessInfo.processInfo.systemUptime
        if !force, now - lastStatusCheck < Probe.statusInterval { return true }
        lastStatusCheck = now
        let status: HostStatus
        if opts.simMotion {
            status = simulatedStatus
        } else if let tracker {
            status = tracker.status()
        } else {
            return true
        }
        if reporter.report(status) { return true }
        note("状态帧写不出去（stdout 不可写），退出")
        return false
    }

    func handleHostCommands() {
        guard let reader = commandReader else { return }
        for message in reader.readAvailable() {
            let cmd = message["cmd"] as? String ?? ""
            switch cmd {
            case "zero":
                stream.zero()
            case "stop":
                note("收到 stop 命令，退出")
                shouldQuit = true
            case "set":
                if let v = message["yawSign"] as? NSNumber { yawSign = v.doubleValue < 0 ? -1 : 1 }
                if let v = message["pitchSign"] as? NSNumber { pitchSign = v.doubleValue < 0 ? -1 : 1 }
                if let v = message["rollSign"] as? NSNumber { rollSign = v.doubleValue < 0 ? -1 : 1 }
                stream.updateSigns(yaw: yawSign, pitch: pitchSign, roll: rollSign)
                stream.zero()
            case "sim-status":
                guard opts.simMotion else {
                    sink?.sendRaw(["type": "error", "message": "sim-status 只在 --sim-motion 下可用"])
                    break
                }
                guard let next = simStatus(simulatedStatus, applying: message) else {
                    sink?.sendRaw(["type": "error", "message": "sim-status 的字段不合法"])
                    break
                }
                simulatedStatus = next
                // 和真实耳机一样：没有授权、数据不可用或耳机断开时没有姿态。
                // 先停样本再报状态，先报状态再恢复样本，状态帧两侧的姿态帧都与它一致。
                if !next.allowsPoses { sim?.stop() }
                if !reportStatus(force: true) { shouldQuit = true }
                if next.allowsPoses, headTrackingOn { sim?.start() }
            case "__malformed__":
                sink?.sendRaw(["type": "error", "message": "不是合法的 JSON"])
            default:
                sink?.sendRaw(["type": "error", "message": "未知命令 \(cmd)"])
            }
        }
        if reader.closed { shouldQuit = true }
    }

    // MARK: 终端

    func enterRawMode() {
        stdinIsTTY = isatty(STDIN_FILENO) == 1
        guard stdinIsTTY else {
            note("标准输入不是终端，键盘控制不可用；位置只能用命令行选项定，Ctrl-C 退出")
            return
        }
        var attrs = termios()
        guard tcgetattr(STDIN_FILENO, &attrs) == 0 else { return }
        savedTermios = attrs
        var raw = attrs
        raw.c_lflag &= ~tcflag_t(ICANON | ECHO)
        raw.c_cc.0 = 1  // VMIN
        raw.c_cc.1 = 0  // VTIME
        tcsetattr(STDIN_FILENO, TCSANOW, &raw)
    }

    func restoreTerminal() {
        if let saved = savedTermios {
            var attrs = saved
            tcsetattr(STDIN_FILENO, TCSANOW, &attrs)
            savedTermios = nil
        }
        if !statusShown.isEmpty {
            statusHandle.write(Data("\r\u{1b}[K".utf8))
            statusShown = ""
        }
    }

    func readKeys(timeoutMilliseconds: Int32) -> [Character] {
        guard !stdinEOF else { return [] }
        var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        let ready = poll(&descriptor, 1, timeoutMilliseconds)
        guard ready > 0, (descriptor.revents & Int16(POLLIN)) != 0 else { return [] }
        var bytes = [UInt8](repeating: 0, count: 32)
        let count = read(STDIN_FILENO, &bytes, bytes.count)
        guard count > 0 else {
            stdinEOF = true
            return []
        }
        var chars: [Character] = []
        for byte in bytes[0..<count] {
            if byte == 0x1b {
                chars.append("\u{1b}")
            } else if byte >= 0x20, byte < 0x7f, let scalar = Unicode.Scalar(UInt32(byte)) {
                chars.append(Character(scalar))
            }
        }
        return chars
    }

    // MARK: 按键

    func handle(_ keys: [Character]) {
        for key in keys {
            switch key {
            case "1": azimuth = -60
            case "2": azimuth = -30
            case "3": azimuth = 0
            case "4": azimuth = 30
            case "5": azimuth = 60
            case ",": azimuth = wrap180(azimuth - 5)
            case ".": azimuth = wrap180(azimuth + 5)
            case "-": elevation = fclamp(elevation - 5, -90, 90)
            case "=": elevation = fclamp(elevation + 5, -90, 90)
            case "a":
                algoIndex = (algoIndex + 1) % algorithmTable.count
                if useAudio { player.renderingAlgorithm = algorithmTable[algoIndex].value }
                note("算法 → \(algorithmTable[algoIndex].name)")
            case "s":
                sweeping.toggle()
                if sweeping && sweepRate == 0 { sweepRate = 30 }
                note(sweeping ? String(format: "方位扫描开，%.0f 度/秒", sweepRate) : "方位扫描关")
            case "t":
                setHeadTracking(!headTrackingOn)
            case "r":
                stream.zero()
                azimuth = opts.azimuth
                elevation = opts.elevation
                note("参考归零，位置回到起始值")
            case "?": statusPrint(keyHelp)
            case "q", "\u{1b}": shouldQuit = true
            default: break
            }
        }
    }

    // MARK: 状态行

    func azimuthLabel() -> String {
        let a = azimuth
        if a == 0 { return "正前" }
        return a < 0 ? String(format: "左%.0f°", -a) : String(format: "右%.0f°", a)
    }

    func headText() -> String {
        let source = opts.simMotion ? "sim" : headMode.rawValue
        var text = "\(source)\(headTrackingOn ? " 开" : " 关")"
        if headTrackingOn, (headMode == .motion || opts.simMotion) {
            if let frame = stream.pose() {
                text += String(format: " yaw%+.0f° pitch%+.0f° roll%+.0f° 采样 %d 发出 %d",
                               frame.yaw, frame.pitch, frame.roll, frame.sequence, stream.sentCount)
                if useAudio {
                    listenerLock.lock()
                    let updates = listenerUpdates
                    listenerLock.unlock()
                    text += " listener \(updates)"
                }
            } else {
                text += " 等姿态…"
            }
            if let err = tracker?.errorText { text += " 出错:\(err)" }
        }
        return text
    }

    func drawStatus(force: Bool = false) {
        let text: String
        if useAudio {
            text = String(format: "方位 %@ (%+.0f°)  仰角 %+.0f°  距离 %.2fm  算法 %@  %@  头动 %@  [?]帮助",
                          azimuthLabel(), azimuth, elevation, opts.distance,
                          algorithmTable[algoIndex].name, sourceDescription, headText())
        } else {
            text = "只跑姿态输出（没声音）  出口 \(opts.pose)  头动 \(headText())"
        }
        if !force {
            if text == statusShown { return }
            if !stdinIsTTY, Date().timeIntervalSince(lastStatusPrinted) < 1.0 { return }
        }
        lastStatusPrinted = Date()
        var line = text
        if line.count < statusShown.count {
            line += String(repeating: " ", count: statusShown.count - line.count)
        }
        statusShown = text
        if stdinIsTTY {
            statusHandle.write(Data(("\r" + line).utf8))
        } else {
            statusHandle.write(Data(("\r" + line + "\n").utf8))
        }
    }

    // MARK: 主循环

    func startPoseServer() {
        guard let server = wsServer else { return }
        do {
            try server.start()
            note("姿态 WebSocket 服务端：\(server.url)（只监听回环地址，每帧一条 JSON 文本消息）")
        } catch {
            warn("WebSocket 起不来：\(error.localizedDescription)")
            exit(4)
        }
    }

    func run() throws {
        switch opts.pose {
        case "native":
            commandReader = HostCommandReader()
            let sink = self.sink
            statusReporter = StatusReporter { text in sink?.sendJSON(text) ?? false }
        case "ws":
            startPoseServer()
        default:
            break
        }
        defer { wsServer?.stop() }

        if !useAudio {
            note(opts.simMotion ? "--no-audio：不出声，只跑合成姿态输出" : "--no-audio：不出声，只跑 AirPods 姿态输出")
            prepareHeadTracking()
            if opts.pose == "native" {
                note("Chrome Native Messaging 模式：stdin 收命令，stdout 出姿态帧，日志在 stderr")
            }
            if opts.pose == "ws" {
                note("WebSocket 模式：日志与状态行走 stderr，姿态帧只从 \(wsServer?.url ?? "") 发出去")
            }
            // 状态帧先于任何姿态帧：这时姿态源还没有启动
            if !reportStatus(force: true) { return }
            // 发送不在这里：样本一进 PoseStream 就发出去了，这个循环只管按键、状态行和退出
            setHeadTracking(true)
            enterRawMode()
            defer { restoreTerminal() }
            drawStatus(force: true)
            while !shouldQuit {
                if opts.pose == "native" {
                    let ready = pollForInput(milliseconds: 50)
                    if ready { handleHostCommands() }
                } else {
                    let keys = readKeys(timeoutMilliseconds: 100)
                    if !keys.isEmpty { handle(keys) }
                }
                if gInterrupt { shouldQuit = true }
                if noteDownstreamFailure() { break }
                if !reportStatus() { break }
                drawStatus()
            }
            tracker?.stop()
            sim?.stop()
            restoreTerminal()
            note("已停止（发出 \(stream.sentCount) 帧姿态）。")
            return
        }

        note("默认输出设备：\(defaultOutputDeviceName() ?? "没拿到（引擎还是会用系统默认输出）")")
        note("用前先把系统输出切到 AirPods；想和 Chrome 对照就用同一段音频")
        try setUpAudio()
        note("声源：\(sourceDescription)；source-mode \(opts.sourceMode)；输出类型 \(opts.outputType)")
        prepareHeadTracking()
        // 状态帧先于任何姿态帧：这时姿态源还没有启动
        if !reportStatus(force: true) { return }
        // 合成源不碰 CoreMotion，直接开；真实耳机仍要按 t（不在启动时触发授权）
        if opts.simMotion { setHeadTracking(true) }
        applyPosition()
        enterRawMode()
        defer { restoreTerminal() }
        startSource()
        note("开始播放。按键 ? 看说明，q 退出")
        statusPrint(keyHelp)
        drawStatus(force: true)

        var last = Date()
        while !shouldQuit {
            let keys = readKeys(timeoutMilliseconds: 100)
            if !keys.isEmpty { handle(keys) }
            if gInterrupt { shouldQuit = true }

            let now = Date()
            let dt = now.timeIntervalSince(last)
            last = now
            if sweeping { azimuth = wrap180(azimuth + sweepRate * Float(dt)) }
            applyPosition()
            // listener 不在这里更新：它跟着样本走（installListenerObserver），
            // 否则会被这个 100 ms 的 poll 拖成 10 Hz
            if noteDownstreamFailure() { shouldQuit = true }
            if !reportStatus() { shouldQuit = true }
            drawStatus()
        }

        tracker?.stop()
        sim?.stop()
        stopSource()
        engine.stop()
        restoreTerminal()
        note("已停止。")
    }

    func pollForInput(milliseconds: Int32) -> Bool {
        var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        let ready = poll(&descriptor, 1, milliseconds)
        return ready > 0 && (descriptor.revents & Int16(POLLIN)) != 0
    }
}

// MARK: - 入口

nonisolated(unsafe) var gInterrupt = false

signal(SIGPIPE, SIG_IGN)

let launchArguments = Array(CommandLine.arguments.dropFirst())
let launchContext = LaunchContext(
    arguments: launchArguments,
    launchServicesBundleID: ProcessInfo.processInfo.environment["__CFBundleIdentifier"],
    ownBundleID: Bundle.main.bundleIdentifier,
    parentPID: getppid(),
    hasTerminal: isatty(STDIN_FILENO) == 1 || isatty(STDOUT_FILENO) == 1 || isatty(STDERR_FILENO) == 1)
switch launchMode(launchContext) {
case .foregroundAuthorization:
    // 顶层代码就在主线程上，但编译器不这样认定
    MainActor.assumeIsolated { runForegroundAuthorization() }
case .unattended:
    warn("没有参数、没有终端，也认不出是被当作应用打开的：不出声，直接退出。"
         + "要请求授权就用 open 打开应用包；要试听就在终端里运行。")
    exit(2)
case .host, .commandLine:
    break
}

// 这两个信号只置标志，由 Probe 的主循环读。放在前台授权之后装：
// 那条路径没有这个循环，SIGTERM 应当按系统默认直接结束进程。
signal(SIGINT, { _ in gInterrupt = true })
signal(SIGTERM, { _ in gInterrupt = true })

let options = parseArguments(effectiveArguments(launchArguments))
let probe = Probe(options)
do {
    try probe.run()
} catch {
    warn("出错：\(error.localizedDescription)")
    exit(1)
}
