// hoststatus.swift — 头部追踪的状态帧、启动方式判定、前台授权的等待规则
//
// 只依赖 Foundation，不碰 CoreMotion，也不出界面：probe 和 tests/status-selftest 共用这一份，
// 所以这里的规则可以在不触发任何授权的前提下自检。
//
// 状态帧的字段与取值由扩展侧共用的契约（v1）固定：
//   {"type":"status","v":1,"source":"motion","auth":"notDetermined","available":true,"headphones":null,"error":null}

import Foundation

// MARK: - 状态帧

enum PoseSource: String {
    case motion, sim
}

/// 「运动与健身」授权状态。notRequired 只用于合成源。
enum AuthState: String {
    case authorized, denied, restricted, notDetermined, notRequired, unknown
}

struct HostStatus: Equatable {
    static let version = 1
    /// error 字段的长度上限，按 UTF-16 码元计（扩展那边的 String.length 数的就是这个）
    static let maxErrorLength = 200

    let source: PoseSource
    let auth: AuthState
    let available: Bool
    /// 耳机的运动数据通道是否连着；还不知道时为 nil
    let headphones: Bool?
    let error: String?

    init(source: PoseSource, auth: AuthState, available: Bool, headphones: Bool?, error: String?) {
        self.source = source
        self.auth = auth
        self.available = available
        self.headphones = headphones
        // 先截断再比较：超长错误文本只在前 200 个码元里有变化时才算「字段变了」
        self.error = HostStatus.clip(error)
    }

    /// 合成源启动时的状态；之后只有测试用的 sim-status 命令会改它
    static let sim = HostStatus(source: .sim, auth: .notRequired, available: true, headphones: true, error: nil)

    /// 这种状态下会不会有姿态：有授权（或不需要授权）、数据可用、耳机没有断开
    var allowsPoses: Bool {
        (auth == .authorized || auth == .notRequired) && available && headphones != false
    }

    /// 截到 maxErrorLength 个 UTF-16 码元以内，不把一个字符从中间切开；空文本当作没有错误
    static func clip(_ text: String?) -> String? {
        guard let text, !text.isEmpty else { return nil }
        if text.utf16.count <= maxErrorLength { return text }
        var out = ""
        var units = 0
        for character in text {
            let n = character.utf16.count
            if units + n > maxErrorLength { break }
            out.append(character)
            units += n
        }
        return out.isEmpty ? nil : out
    }

    /// 一帧状态的 JSON 文本。字段顺序固定，和契约里的例子一致。
    var json: String {
        let phones = headphones.map { $0 ? "true" : "false" } ?? "null"
        let err = error.map(jsonString) ?? "null"
        return "{\"type\":\"status\",\"v\":\(HostStatus.version),\"source\":\"\(source.rawValue)\","
            + "\"auth\":\"\(auth.rawValue)\",\"available\":\(available ? "true" : "false"),"
            + "\"headphones\":\(phones),\"error\":\(err)}"
    }
}

/// 把任意文本写成 JSON 字符串字面量（带两侧引号）
func jsonString(_ text: String) -> String {
    var out = "\""
    for scalar in text.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            // U+2028 / U+2029 在 JSON 里合法，但转义掉更稳妥：有些消费方按行切分
            if scalar.value < 0x20 || scalar.value == 0x2028 || scalar.value == 0x2029 {
                out += String(format: "\\u%04x", scalar.value)
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
    }
    return out + "\""
}

/// 「启动时发一帧，之后只在字段变化时再发」的那一层。只在一个线程上用。
final class StatusReporter {
    private var last: HostStatus? = nil
    private let write: (String) -> Bool

    /// write 返回 false 表示下游已经断了
    init(write: @escaping (String) -> Bool) {
        self.write = write
    }

    /// 和上一帧相同就不发。返回 false 表示这一帧没写出去（没写出去的不算「已发」，下次仍会再试）。
    func report(_ status: HostStatus) -> Bool {
        if status == last { return true }
        guard write(status.json) else { return false }
        last = status
        return true
    }
}

/// 合成源专用的 sim-status 命令：按消息里给出的字段改状态，没给的字段保持原值。
/// 字段的类型或取值不对时返回 nil，状态不变。source 不能改。
func simStatus(_ current: HostStatus, applying message: [String: Any]) -> HostStatus? {
    var auth = current.auth
    var available = current.available
    var headphones = current.headphones
    var error = current.error
    // JSON 里的 true/false 解析出来是 CFBoolean；数字 0/1 不算布尔
    func bool(_ value: Any) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
    if let value = message["auth"] {
        guard let text = value as? String, let parsed = AuthState(rawValue: text) else { return nil }
        auth = parsed
    }
    if let value = message["available"] {
        guard let parsed = bool(value) else { return nil }
        available = parsed
    }
    if let value = message["headphones"] {
        if value is NSNull {
            headphones = nil
        } else {
            guard let parsed = bool(value) else { return nil }
            headphones = parsed
        }
    }
    if let value = message["error"] {
        if value is NSNull {
            error = nil
        } else {
            guard let text = value as? String else { return nil }
            error = text
        }
    }
    return HostStatus(source: current.source, auth: auth, available: available, headphones: headphones, error: error)
}

// MARK: - 启动方式

/// Chrome 拉起 native host 时传进来的调用方 origin
func isCallerOrigin(_ argument: String) -> Bool {
    argument.hasPrefix("chrome-extension://") || argument.hasPrefix("extension://")
}

/// Chrome 拉起 host 时不传自定义参数，host 模式的选项固定在这里。
/// --pose-rate 30 是发送间隔下限：AirPods 约 25 Hz，40 ms 一帧不会被丢；
/// 万一样本更密，压到最多约 30 帧/秒，避免把 Native Messaging 塞满。
let hostModeArguments = ["--no-audio", "--head-tracking", "motion", "--pose", "native", "--pose-rate", "30"]

/// Chrome 把调用方 origin 放在第一个参数。只认这个位置：别处出现的 origin 和以前一样被忽略，
/// 不会因此改掉命令行上写明的用法。
func isHostLaunch(_ arguments: [String]) -> Bool {
    arguments.first.map(isCallerOrigin) ?? false
}

/// 交给选项解析的参数。origin 一律去掉。host 模式下先放固定的选项，再接上其余参数，
/// 所以写在 origin 后面的选项能覆盖 host 模式的默认值；
/// Chrome 在 Windows 上另外传的 --parent-window=… 也去掉，免得被当成未知选项。
func effectiveArguments(_ arguments: [String]) -> [String] {
    let rest = arguments.filter { !isCallerOrigin($0) }
    guard isHostLaunch(arguments) else { return rest }
    return hostModeArguments + rest.filter { !$0.hasPrefix("--parent-window=") }
}

enum LaunchMode: Equatable {
    /// 用户在访达里双击应用，或 open 应用包：请求一次运动数据授权，出结果就退出
    case foregroundAuthorization
    /// Chrome 拉起：第一个参数是调用方 origin
    case host
    /// 从终端按命令行选项运行（试听、--pose ws、--sim-motion 等）
    case commandLine
    /// 没有参数、没有终端、父进程是 launchd，又认不出是被当作应用打开的：
    /// 没有人能操作它，按试听出声只会留下一个停不掉的进程，所以直接退出
    case unattended
}

struct LaunchContext {
    /// 不含 argv[0]
    var arguments: [String]
    /// 环境变量 __CFBundleIdentifier：LaunchServices 启动应用时设成那个应用的标识符，子进程会继承
    var launchServicesBundleID: String?
    /// 本程序自己的 CFBundleIdentifier
    var ownBundleID: String?
    var parentPID: Int32
    /// stdin / stdout / stderr 里有没有终端
    var hasTerminal: Bool
}

/// 前台授权只在三个条件都成立时进入：没有任何参数；LaunchServices 标出的应用就是本程序；
/// 父进程是 launchd。被当作应用打开时三条都成立。
/// 误入的代价是弹出系统授权窗，所以宁可进不去：
///   - 在终端里不带参数运行，环境里的标识符是终端的，仍然是试听；
///   - 脚本把它放到后台后自己退出，父进程变成 launchd，但标识符仍是别人的，不请求授权；
///   - 没有命令行开关能进入：从终端启动时系统把授权记在终端名下，对 Chrome 拉起的 host 没有用。
func launchMode(_ context: LaunchContext) -> LaunchMode {
    if isHostLaunch(context.arguments) { return .host }
    guard context.arguments.isEmpty else { return .commandLine }
    if context.parentPID == 1 {
        if let own = context.ownBundleID, !own.isEmpty, context.launchServicesBundleID == own {
            return .foregroundAuthorization
        }
        if !context.hasTerminal { return .unattended }
    }
    return .commandLine
}

// MARK: - 前台授权的等待规则

enum AuthOutcome: Equatable {
    case authorized, denied, restricted
    /// 等到期限仍没有结果
    case pending

    /// 前台授权模式的退出码。避开既有的 1（出错）、2（用法）、3（音频）、4（端口）。
    var exitCode: Int32 {
        switch self {
        case .authorized: return 0
        case .denied: return 10
        case .restricted: return 11
        case .pending: return 12
        }
    }
}

/// 等待期间每次查到授权状态后调用：返回 nil 表示继续等。
/// 已有明确结果时立即返回；一直没有结果时到 deadline 秒返回 pending，所以不会无限等下去。
func authOutcome(status: AuthState, elapsed: Double, deadline: Double) -> AuthOutcome? {
    switch status {
    case .authorized: return .authorized
    case .denied: return .denied
    case .restricted: return .restricted
    case .notDetermined, .notRequired, .unknown:
        return elapsed >= deadline ? .pending : nil
    }
}
