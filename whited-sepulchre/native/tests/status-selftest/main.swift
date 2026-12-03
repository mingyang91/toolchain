// status-selftest/main.swift — 状态帧、启动方式判定、前台授权等待规则的自检
//
// 编译并运行（在 native/ 下）：
//   ./build.sh selftest
// 等价于：
//   swiftc -O -target arm64-apple-macosx14.0 -o build/status-selftest \
//     hoststatus.swift tests/status-selftest/main.swift
//   ./build/status-selftest build/WhitedSepulchreProbe.app/Contents/MacOS/probe build/probe
//
// 两部分：
//   1. hoststatus.swift 里的纯函数，不启动任何程序。
//   2. 对命令行上给出的每个 probe 路径，按 Chrome 的方式拉起它（参数里带调用方 origin），
//      从 stdout 读 Native Messaging 帧，核对状态帧的顺序与更新。
//
// 第 2 部分只用合成姿态源（--sim-motion）：不碰 CoreMotion，不触发任何授权，不出声，不开窗口。
// 「参数里只有 origin」和前台授权这两条真实路径会碰授权，这里不运行，只自检它们的判定规则。

import Foundation

var checks = 0
var failures = 0

func check(_ name: String, _ ok: Bool, _ detail: String = "") {
    checks += 1
    if ok {
        print("PASS  \(name)")
    } else {
        failures += 1
        print("FAIL  \(name)\(detail.isEmpty ? "" : "  — \(detail)")")
    }
}

func parse(_ json: String) -> [String: Any]? {
    (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any]
}

// MARK: - 1. 状态帧的内容

print("== 状态帧（纯函数） ==")

let contractExample = "{\"type\":\"status\",\"v\":1,\"source\":\"motion\",\"auth\":\"notDetermined\","
    + "\"available\":true,\"headphones\":null,\"error\":null}"
let undetermined = HostStatus(source: .motion, auth: .notDetermined, available: true, headphones: nil, error: nil)
check("状态帧与契约里的例子逐字相同", undetermined.json == contractExample, undetermined.json)

check("合成源的状态固定为 sim / notRequired / available / headphones",
      HostStatus.sim.json == "{\"type\":\"status\",\"v\":1,\"source\":\"sim\",\"auth\":\"notRequired\","
          + "\"available\":true,\"headphones\":true,\"error\":null}", HostStatus.sim.json)

// 错误文本里的引号、反斜杠、换行、控制字符、行分隔符都要能被解析回原文
let nasty = "读取失败: \"x\" \\ 路径\n第二行\t制表\u{01}\u{2028}尾"
let nastyStatus = HostStatus(source: .motion, auth: .denied, available: false, headphones: false, error: nasty)
let nastyParsed = parse(nastyStatus.json)
check("带特殊字符的错误文本解析回来与原文相同", nastyParsed?["error"] as? String == nasty, nastyStatus.json)
check("状态帧是单行文本（不含原始换行与 U+2028）",
      !nastyStatus.json.contains("\n") && !nastyStatus.json.contains("\u{2028}"))
check("headphones=false 与 available=false 写成 JSON 布尔",
      nastyParsed?["headphones"] as? Bool == false && nastyParsed?["available"] as? Bool == false)
check("状态帧不带 q", nastyParsed?["q"] == nil)

let long = String(repeating: "错", count: 300)
check("错误文本截到 200 个字符", HostStatus.clip(long)?.utf16.count == 200)
check("恰好 200 个字符的不截", HostStatus.clip(String(repeating: "a", count: 200))?.count == 200)
// 一个 emoji 占两个 UTF-16 码元：199 个普通字符之后放不下它，整个去掉，不留半个
let astral = String(repeating: "a", count: 199) + "😀" + "尾"
let clipped = HostStatus.clip(astral)
check("截断不把一个字符从中间切开", clipped == String(repeating: "a", count: 199), "\(clipped?.utf16.count ?? -1)")
check("截断后的状态帧仍是合法 JSON",
      parse(HostStatus(source: .motion, auth: .authorized, available: true, headphones: true,
                       error: String(repeating: "😀", count: 150)).json) != nil)
check("空错误文本当作没有错误", HostStatus.clip("") == nil && HostStatus.clip(nil) == nil)
// 超长错误只在 200 个字符之后不同：对扩展来说是同一个状态，不该再发一帧
check("只在截断点之后不同的两段错误算同一个状态",
      HostStatus(source: .motion, auth: .denied, available: true, headphones: nil, error: long + "甲")
          == HostStatus(source: .motion, auth: .denied, available: true, headphones: nil, error: long + "乙"))

// MARK: - 2. 只在变化时发送

print("== 只在字段变化时发送 ==")

var written: [String] = []
var writable = true
let reporter = StatusReporter { text in
    guard writable else { return false }
    written.append(text)
    return true
}
let authorized = HostStatus(source: .motion, auth: .authorized, available: true, headphones: nil, error: nil)
check("第一次报告一定发出", reporter.report(undetermined) && written.count == 1)
check("字段没变不重发", reporter.report(undetermined) && written.count == 1)
check("auth 变了再发一帧", reporter.report(authorized) && written.count == 2)
let connected = HostStatus(source: .motion, auth: .authorized, available: true, headphones: true, error: nil)
check("headphones 从未知变成已连接再发一帧", reporter.report(connected) && written.count == 3)
check("变回先前的状态也算变化", reporter.report(authorized) && written.count == 4)
writable = false
check("写不出去时返回 false", !reporter.report(connected))
writable = true
check("上次没写出去的状态下次仍会发出", reporter.report(connected) && written.count == 5
      && written.last == connected.json)

// MARK: - 3. sim-status 命令

print("== sim-status 命令 ==")

func message(_ json: String) -> [String: Any] { parse(json) ?? [:] }

let denied = simStatus(.sim, applying: message("{\"cmd\":\"sim-status\",\"auth\":\"denied\"}"))
check("只给 auth 时其余字段不变",
      denied == HostStatus(source: .sim, auth: .denied, available: true, headphones: true, error: nil))
let cleared = simStatus(.sim, applying: message("{\"headphones\":null,\"available\":false,\"error\":\"x\"}"))
check("headphones 可以设回未知，error 可以给文本",
      cleared == HostStatus(source: .sim, auth: .notRequired, available: false, headphones: nil, error: "x"))
let restored = cleared.flatMap { simStatus($0, applying: message("{\"error\":null}")) }
check("error 给 null 清掉错误，其余字段不变",
      restored == HostStatus(source: .sim, auth: .notRequired, available: false, headphones: nil, error: nil))
check("不认识的 auth 取值被拒绝", simStatus(.sim, applying: message("{\"auth\":\"bogus\"}")) == nil)
check("available 给数字 1 被拒绝（要布尔）", simStatus(.sim, applying: message("{\"available\":1}")) == nil)
check("headphones 给字符串被拒绝", simStatus(.sim, applying: message("{\"headphones\":\"yes\"}")) == nil)
check("source 改不了", simStatus(.sim, applying: message("{\"source\":\"motion\"}"))?.source == .sim)

// 合成源在这些状态下停发姿态，扩展才走得到对应的提示（否则 3 秒内有姿态帧就一直是「工作中」）
func poses(_ auth: AuthState, available: Bool = true, headphones: Bool? = true) -> Bool {
    HostStatus(source: .sim, auth: auth, available: available, headphones: headphones, error: nil).allowsPoses
}
check("已授权、不需要授权时有姿态；耳机状态未知时也有",
      poses(.authorized) && poses(.notRequired) && poses(.authorized, headphones: nil))
check("没有授权、数据不可用、耳机断开时没有姿态",
      !poses(.notDetermined) && !poses(.denied) && !poses(.restricted) && !poses(.unknown)
          && !poses(.authorized, available: false) && !poses(.authorized, headphones: false))

// MARK: - 4. 启动方式

print("== 启动方式判定 ==")

let ownID = "com.whitedsepulchre.spatial-probe"
let origin = "chrome-extension://lpchajlokhmnppgnancdkbfehhkfmkeh/"

func mode(_ arguments: [String], launchServices: String? = nil, own: String? = ownID,
          parent: Int32 = 500, terminal: Bool = true) -> LaunchMode {
    launchMode(LaunchContext(arguments: arguments, launchServicesBundleID: launchServices,
                             ownBundleID: own, parentPID: parent, hasTerminal: terminal))
}

check("参数里只有 origin → host 模式", mode([origin], parent: 1, terminal: false) == .host)
check("origin 加别的参数仍是 host 模式", mode([origin, "--sim-motion"]) == .host)
// Chrome 在 Windows 上还会在 origin 之后带 --parent-window=…；这里不该因为它拒绝启动
check("origin 后面带 --parent-window 仍是 host 模式", mode([origin, "--parent-window=0"]) == .host)
check("origin 不在第一个参数 → 不是 host 模式，按命令行选项运行",
      mode(["--pose", "stdout", "--sim-motion", origin]) == .commandLine)

check("被当作应用打开（LaunchServices 标出的就是本程序，父进程是 launchd）→ 前台授权",
      mode([], launchServices: ownID, parent: 1, terminal: false) == .foregroundAuthorization)
// 下面几条都是「不该弹授权窗」的情形
check("终端里不带参数运行 → 仍是试听", mode([], launchServices: "com.apple.Terminal") == .commandLine)
check("终端里不带参数、输入输出都重定向（父进程还在）→ 仍是试听",
      mode([], launchServices: "com.apple.Terminal", terminal: false) == .commandLine)
// 脚本把它放到后台后自己退出：父进程变成 launchd，但环境里的标识符是终端的，或者根本没有
check("被 launchd 收养、还连着终端 → 仍是试听",
      mode([], launchServices: "com.apple.Terminal", parent: 1, terminal: true) == .commandLine)
check("被 launchd 收养、没有终端 → 不请求授权，也不出声，直接退出",
      mode([], launchServices: "com.apple.Terminal", parent: 1, terminal: false) == .unattended
          && mode([], launchServices: nil, parent: 1, terminal: false) == .unattended)
// 前台授权进程自己派生的子进程会继承同一个标识符，但父进程不是 launchd
check("继承了本程序的标识符、父进程不是 launchd → 仍是试听",
      mode([], launchServices: ownID, parent: 500, terminal: false) == .commandLine)
check("自己的标识符读不到时不把两个空值当成相等",
      mode([], launchServices: nil, own: nil, parent: 1, terminal: false) == .unattended
          && mode([], launchServices: "", own: "", parent: 1, terminal: false) == .unattended)
check("带任何命令行选项 → 按选项运行",
      mode(["--no-audio", "--pose", "stdout", "--sim-motion"], launchServices: ownID, parent: 1,
           terminal: false) == .commandLine)
// 没有命令行开关能进入前台授权：从终端启动时授权会记在终端名下
check("不认识的单个选项不会进入前台授权",
      mode(["--authorize"], launchServices: ownID, parent: 1, terminal: false) == .commandLine)

check("只有 origin 时的等价选项与原包装脚本相同",
      effectiveArguments([origin])
          == ["--no-audio", "--head-tracking", "motion", "--pose", "native", "--pose-rate", "30"])
check("origin 后面的选项接在 host 模式的选项之后（能盖过默认值）",
      effectiveArguments([origin, "--sim-motion", "--pose-rate", "0"])
          == ["--no-audio", "--head-tracking", "motion", "--pose", "native", "--pose-rate", "30",
              "--sim-motion", "--pose-rate", "0"])
check("origin 与 --parent-window 都不交给选项解析",
      effectiveArguments([origin, "--parent-window=0"]) == hostModeArguments)
check("origin 不在第一个参数时只被去掉，不补 host 模式的选项",
      effectiveArguments(["--pose", "stdout", "--sim-motion", origin]) == ["--pose", "stdout", "--sim-motion"])
check("没有 origin 时参数原样交给选项解析",
      effectiveArguments(["--pose", "ws", "--sim-motion"]) == ["--pose", "ws", "--sim-motion"]
          && effectiveArguments([]).isEmpty)

// MARK: - 5. 前台授权的等待规则

print("== 前台授权的等待规则 ==")

check("已授权 → 立即结束，退出码 0",
      authOutcome(status: .authorized, elapsed: 0, deadline: 120) == .authorized
          && AuthOutcome.authorized.exitCode == 0)
check("已拒绝 → 立即结束", authOutcome(status: .denied, elapsed: 0, deadline: 120) == .denied)
check("受限 → 立即结束", authOutcome(status: .restricted, elapsed: 0, deadline: 120) == .restricted)
check("尚未决定且没到期限 → 继续等", authOutcome(status: .notDetermined, elapsed: 119.9, deadline: 120) == nil)
check("尚未决定且到了期限 → 以「暂未得到结果」结束，不会一直等",
      authOutcome(status: .notDetermined, elapsed: 120, deadline: 120) == .pending
          && authOutcome(status: .unknown, elapsed: 500, deadline: 120) == .pending)
check("期限过后才给出的结果仍按结果算",
      authOutcome(status: .authorized, elapsed: 500, deadline: 120) == .authorized)
// README 和窗口文案里写的就是这四个数；1–4 已被出错、用法、音频、端口占用
check("退出码：已授权 0，已拒绝 10，受限 11，暂未得到结果 12",
      AuthOutcome.authorized.exitCode == 0 && AuthOutcome.denied.exitCode == 10
          && AuthOutcome.restricted.exitCode == 11 && AuthOutcome.pending.exitCode == 12)

// MARK: - 6. 端到端：按 Chrome 的方式拉起 probe

/// 一个被拉起的 host：stdin 写命令帧，stdout 读帧
final class Host {
    let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var buffer: [UInt8] = []

    init(path: String, arguments: [String]) throws {
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
    }

    func send(_ json: String) {
        let payload = [UInt8](Data(json.utf8))
        var length = UInt32(payload.count).littleEndian
        var frame = [UInt8]()
        withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
        frame.append(contentsOf: payload)
        input.fileHandleForWriting.write(Data(frame))
    }

    /// 读一帧；timeout 秒内没有完整的一帧就返回 nil
    func next(timeout: Double = 5) -> [String: Any]? {
        let fd = output.fileHandleForReading.fileDescriptor
        let deadline = Date().addingTimeInterval(timeout)
        while true {
            if buffer.count >= 4 {
                let length = Int(buffer[0]) | (Int(buffer[1]) << 8) | (Int(buffer[2]) << 16) | (Int(buffer[3]) << 24)
                if buffer.count >= 4 + length {
                    let payload = Data(buffer[4..<(4 + length)])
                    buffer.removeSubrange(0..<(4 + length))
                    return (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any]
                }
            }
            let left = deadline.timeIntervalSinceNow
            if left <= 0 { return nil }
            var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            guard poll(&descriptor, 1, Int32(left * 1000) + 1) > 0 else { continue }
            var chunk = [UInt8](repeating: 0, count: 65536)
            let n = read(fd, &chunk, chunk.count)
            if n <= 0 { return nil }
            buffer.append(contentsOf: chunk[0..<n])
        }
    }

    /// 一直读到 stop 认可的那一帧为止，返回途中读到的全部帧（含最后那一帧）；超时返回 nil
    func collect(until stop: ([String: Any]) -> Bool) -> [[String: Any]]? {
        var frames: [[String: Any]] = []
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            guard let frame = next(timeout: deadline.timeIntervalSinceNow) else { return nil }
            frames.append(frame)
            if stop(frame) { return frames }
        }
        return nil
    }

    /// 等进程退出；超时就强行结束并返回 nil
    func waitForExit(timeout: Double = 5) -> Int32? {
        let deadline = Date().addingTimeInterval(timeout)
        while process.isRunning, Date() < deadline { usleep(20_000) }
        if process.isRunning {
            process.terminate()
            return nil
        }
        return process.terminationStatus
    }
}

func isStatus(_ frame: [String: Any]) -> Bool { frame["type"] as? String == "status" }
func isError(_ frame: [String: Any]) -> Bool { frame["type"] as? String == "error" }

/// JSON 数字，不含布尔：扩展用 typeof v === 'number' 判断，true/false 过不了
func finiteNumber(_ value: Any?) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
          number.doubleValue.isFinite
    else { return nil }
    return number.doubleValue
}

func isPose(_ frame: [String: Any]) -> Bool {
    guard let q = frame["q"] as? [Any], q.count == 4, q.allSatisfy({ finiteNumber($0) != nil }),
          finiteNumber(frame["t"]) != nil
    else { return false }
    return frame["type"] == nil
}

/// 按 Chrome 的方式拉起：第一个参数是调用方 origin。只加 --sim-motion，其余全靠 host 模式的默认值。
func exerciseHost(_ path: String) {
    print("== 端到端（合成姿态）：\(path) ==")
    let host: Host
    do {
        // 合成样本 100 Hz：host 模式的 --pose-rate 30 生效时，发出的帧之间至少隔 33 ms
        host = try Host(path: path, arguments: [origin, "--sim-motion", "--sim-hz", "100"])
    } catch {
        check("拉起 host", false, "\(error)")
        return
    }
    defer { if host.process.isRunning { host.process.terminate() } }

    /// 发一条未知命令，读到它的回包为止，返回途中的帧（不含回包）。
    /// 命令按顺序处理，所以回包之前的帧就是「到这条命令为止 host 发出的全部」。
    func drain(_ marker: String) -> [[String: Any]]? {
        host.send("{\"cmd\":\"\(marker)\"}")
        let frames = host.collect(until: { isError($0) && ($0["message"] as? String)?.contains(marker) == true })
        return frames.map { Array($0.dropLast()) }
    }

    let first = host.next()
    check("第一帧是状态帧，先于任何姿态帧", first.map(isStatus) == true, "\(first ?? [:])")
    check("第一帧的字段：v=1、sim、notRequired、available、headphones，error 为 null，不带 q",
          first?["v"] as? Int == 1 && first?["source"] as? String == "sim"
              && first?["auth"] as? String == "notRequired" && first?["available"] as? Bool == true
              && first?["headphones"] as? Bool == true && first?["error"] is NSNull && first?["q"] == nil,
          "\(first ?? [:])")

    var count = 0
    let poses = host.collect(until: { _ in count += 1; return count == 12 }) ?? []
    check("之后连续 12 帧都是合法姿态帧，状态没变就不再发状态帧",
          poses.count == 12 && poses.allSatisfy(isPose), "\(poses.filter { !isPose($0) })")
    // 比样本时刻的间隔，这是节流本身保证的量：不节流时 100 Hz 的样本相隔约 10 ms。
    // 不比序号：机器忙的时候样本会晚到，序号跳不跳号由调度决定。
    let stamps = poses.compactMap { finiteNumber($0["st"]) }
    let steps = zip(stamps.dropFirst(), stamps).map { $0 - $1 }
    check("只给 origin 就带上了 --pose-rate 30（相邻两帧的样本时刻至少隔 30 ms）",
          steps.count == 11 && steps.allSatisfy { $0 >= 0.030 },
          "间隔（毫秒）\(steps.map { ($0 * 1000).rounded() })")

    // 状态变成「被拒绝、耳机断开」：发一帧新的状态帧，之后不再有姿态帧
    host.send("{\"cmd\":\"sim-status\",\"auth\":\"denied\",\"headphones\":false}")
    let changed = host.collect(until: isStatus)
    check("字段变化后发出一帧新的状态帧",
          changed?.last?["auth"] as? String == "denied" && changed?.last?["headphones"] as? Bool == false
              && changed?.last?["source"] as? String == "sim" && changed?.last?["available"] as? Bool == true,
          "\(changed?.last ?? [:])")
    check("新状态帧之前夹着的都是姿态帧", changed?.dropLast().allSatisfy(isPose) == true)
    usleep(150_000)  // 不节流的话这段时间里会有十几个样本
    let silent = drain("marker-1")
    check("被拒绝、耳机断开的状态下不再发姿态帧", silent?.isEmpty == true, "\(silent?.count ?? -1) 帧")

    // 同样的状态再给一次：不重发
    host.send("{\"cmd\":\"sim-status\",\"auth\":\"denied\"}")
    let unchanged = drain("marker-2")
    check("字段没变时不重发状态帧", unchanged?.isEmpty == true, "\(unchanged ?? [])")

    // 不合法的字段：回一条 error，状态不变
    host.send("{\"cmd\":\"sim-status\",\"auth\":\"bogus\"}")
    let rejected = drain("marker-3")
    check("不合法的 sim-status 回 error，不发状态帧",
          rejected?.count == 1 && rejected?.first.map(isError) == true, "\(rejected ?? [])")

    // 超长错误文本：截到 200 个字符；headphones 回到未知
    let longError = String(repeating: "错", count: 300)
    host.send("{\"cmd\":\"sim-status\",\"auth\":\"authorized\",\"available\":false,\"headphones\":null,"
              + "\"error\":\"\(longError)\"}")
    let clippedFrame = host.collect(until: isStatus)?.last
    check("error 最长 200 个字符，headphones 可以回到 null",
          (clippedFrame?["error"] as? String)?.utf16.count == 200 && clippedFrame?["headphones"] is NSNull
              && clippedFrame?["available"] as? Bool == false && clippedFrame?["auth"] as? String == "authorized",
          "\(clippedFrame ?? [:])")

    // 回到可用的状态：先一帧状态帧，然后姿态帧恢复
    host.send("{\"cmd\":\"sim-status\",\"available\":true,\"headphones\":true,\"error\":null}")
    let resumed = host.collect(until: isPose)
    check("状态恢复后先发状态帧，再恢复姿态帧",
          resumed?.count == 2 && resumed?.first.map(isStatus) == true
              && resumed?.first?["available"] as? Bool == true && resumed?.first?["error"] is NSNull,
          "\(resumed?.dropLast() ?? [])")

    // 既有命令照旧
    host.send("{\"cmd\":\"zero\"}")
    host.send("{\"cmd\":\"stop\"}")
    let status = host.waitForExit()
    check("stop 命令让 host 以退出码 0 结束", status == 0, "退出码 \(status.map(String.init) ?? "超时")")
}

/// 命令行出口（--pose stdout）不带状态帧：既有的消费方按行读，每行都应该是姿态
func exerciseStdout(_ path: String) {
    print("== 命令行出口不受影响：\(path) ==")
    let process = Process()
    let output = Pipe()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = ["--no-audio", "--pose", "stdout", "--sim-motion", "--sim-hz", "100"]
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    do {
        try process.run()
    } catch {
        check("拉起 probe", false, "\(error)")
        return
    }
    defer { if process.isRunning { process.terminate() } }

    let fd = output.fileHandleForReading.fileDescriptor
    var text = [UInt8]()
    let deadline = Date().addingTimeInterval(5)
    while text.filter({ $0 == 0x0a }).count < 5, Date() < deadline {
        var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        guard poll(&descriptor, 1, 200) > 0 else { continue }
        var chunk = [UInt8](repeating: 0, count: 4096)
        let n = read(fd, &chunk, chunk.count)
        if n <= 0 { break }
        text.append(contentsOf: chunk[0..<n])
    }
    let lines = String(decoding: text, as: UTF8.self).split(separator: "\n").prefix(5).map(String.init)
    check("--pose stdout 的前 5 行都是姿态，没有状态帧",
          lines.count == 5 && lines.allSatisfy { parse($0).map(isPose) == true }, "\(lines)")
}

let probes = Array(CommandLine.arguments.dropFirst())
if probes.isEmpty {
    print("（没有给 probe 路径，跳过端到端部分）")
}
for path in probes {
    exerciseHost(path)
    exerciseStdout(path)
}

print("\n\(checks) 项检查，\(failures) 项失败")
exit(failures == 0 ? 0 : 1)
