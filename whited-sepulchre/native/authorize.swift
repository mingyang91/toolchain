// authorize.swift — 前台授权：用户把应用包当作应用打开时走这里
//
// Chrome 在后台拉起 host 时，系统的「运动与健身」授权窗有可能不出现。这个入口让用户自己
// 打开应用，在前台请求一次授权：出了结果（或等到期限）就显示出来，然后退出。
// 它不是常驻进程，也不安装任何东西。
//
// 只依赖 hoststatus.swift 里的等待规则；窗口和 CoreMotion 的部分都在这一个文件里。

import AppKit
import CoreMotion

/// 读「运动与健身」的授权状态。只读，不会让系统弹窗。
func motionAuthState() -> AuthState {
    switch CMHeadphoneMotionManager.authorizationStatus() {
    case .authorized: return .authorized
    case .denied: return .denied
    case .restricted: return .restricted
    case .notDetermined: return .notDetermined
    @unknown default: return .unknown
    }
}

/// 等结果的上限（秒）。到点仍没有结果就按「暂未得到结果」结束。
let authorizationDeadline = 120.0
/// 结果显示出来之后，窗口自己关掉前停留的秒数
let authorizationLinger = 30.0

/// 窗口里显示的文字。outcome 为 nil 表示还在等。
func authorizationMessage(_ outcome: AuthOutcome?) -> String {
    let closing = String(format: "\n\n本窗口 %.0f 秒后自动关闭。", authorizationLinger)
    switch outcome {
    case nil:
        return String(format: "正在向系统请求「运动与健身」授权。\n\n"
                      + "请在系统弹窗里点「允许」。没有看到弹窗时，请先连接并戴上 AirPods。\n\n"
                      + "最多等 %.0f 秒。", authorizationDeadline)
    case .authorized:
        return "已授权读取 AirPods 头部姿态。\n\n回到 Chrome，在扩展弹窗里点「重新检测」。" + closing
    case .denied:
        return "系统拒绝了运动数据授权。\n\n"
            + "到「系统设置 → 隐私与安全性 → 运动与健身」里打开本程序的开关，再打开一次本应用确认。" + closing
    case .restricted:
        return "这台 Mac 上的运动数据访问受系统限制，本程序改不了这一项。\n\n"
            + "请到「系统设置 → 隐私与安全性 → 运动与健身」查看总开关。" + closing
    case .pending:
        return String(format: "等了 %.0f 秒，系统还没有给出授权结果。\n\n"
                      + "请确认 AirPods 已连接并戴上，再打开一次本应用。", authorizationDeadline) + closing
    }
}

/// 样本用不上：开始取数据只是为了让系统询问授权。
/// 写成全局的闭包：它在 CoreMotion 的队列上被调用，不能带着主线程的隔离。
private let discardMotion: CMHeadphoneMotionManager.DeviceMotionHandler = { _, _ in }

private let authorizationWindowSize = NSSize(width: 460, height: 250)

@MainActor
final class AuthorizationApp: NSObject, NSApplicationDelegate, NSWindowDelegate {
    /// 只在真的要请求时才构造
    private var manager: CMHeadphoneMotionManager? = nil
    private let queue: OperationQueue = {
        let q = OperationQueue()
        q.name = "probe.authorize"
        q.maxConcurrentOperationCount = 1
        return q
    }()
    private let label = NSTextField(wrappingLabelWithString: "")
    private var window: NSWindow? = nil
    private var poll: Timer? = nil
    private var linger: Timer? = nil
    private var startedUptime = 0.0
    /// 还没出结果就被关掉时，按「暂未得到结果」退出
    private var exitCode = AuthOutcome.pending.exitCode

    /// 窗口内容：一段文字和一个「退出」按钮。尺寸固定，文字区留够最长那段话的行数。
    func makeContent() -> NSView {
        let size = authorizationWindowSize
        let content = NSView(frame: NSRect(origin: .zero, size: size))
        label.frame = NSRect(x: 20, y: 60, width: size.width - 40, height: size.height - 80)
        let button = NSButton(title: "退出", target: self, action: #selector(quit))
        button.keyEquivalent = "\r"
        button.frame = NSRect(x: size.width - 110, y: 16, width: 90, height: 32)
        content.addSubview(label)
        content.addSubview(button)
        return content
    }

    func show(_ outcome: AuthOutcome?) {
        label.stringValue = authorizationMessage(outcome)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // 没有主菜单就没有 Cmd-Q
        let menuBar = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出", action: #selector(quit), keyEquivalent: "q").target = self
        appItem.submenu = appMenu
        menuBar.addItem(appItem)
        NSApp.mainMenu = menuBar

        let window = NSWindow(contentRect: NSRect(origin: .zero, size: authorizationWindowSize),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "头部追踪授权"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = makeContent()
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
        NSApp.activate()
        begin()
    }

    /// 结果窗口还开着时再次打开应用，系统只把这个实例带到前面。
    /// 这时重新查一遍：用户可能刚去系统设置里改了开关。正在等结果时不打断。
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if poll == nil { begin() }
        return true
    }

    /// 查一次授权状态；还没有决定就请求，并开始等结果
    private func begin() {
        linger?.invalidate()
        linger = nil
        exitCode = AuthOutcome.pending.exitCode
        show(nil)
        startedUptime = ProcessInfo.processInfo.systemUptime
        // 已经有结果（之前允许过或拒绝过）就不再请求
        if let outcome = authOutcome(status: motionAuthState(), elapsed: 0, deadline: authorizationDeadline) {
            finish(outcome)
            return
        }
        log("前台授权：开始请求「运动与健身」授权，最多等 \(Int(authorizationDeadline)) 秒")
        // CMHeadphoneMotionManager 没有单独的「请求授权」方法，开始取数据时系统才询问
        let manager = CMHeadphoneMotionManager()
        manager.startDeviceMotionUpdates(to: queue, withHandler: discardMotion)
        self.manager = manager
        poll = schedule(every: 0.25, repeats: true, #selector(check))
    }

    /// 定时器放进 common 模式：菜单展开或窗口被拖动期间照样触发，期限不会因此推迟
    private func schedule(every interval: TimeInterval, repeats: Bool, _ action: Selector) -> Timer {
        let timer = Timer(timeInterval: interval, target: self, selector: action, userInfo: nil, repeats: repeats)
        RunLoop.main.add(timer, forMode: .common)
        return timer
    }

    @objc private func check() {
        let elapsed = ProcessInfo.processInfo.systemUptime - startedUptime
        if let outcome = authOutcome(status: motionAuthState(), elapsed: elapsed, deadline: authorizationDeadline) {
            finish(outcome)
        }
    }

    private func finish(_ outcome: AuthOutcome) {
        poll?.invalidate()
        poll = nil
        manager?.stopDeviceMotionUpdates()
        manager = nil
        exitCode = outcome.exitCode
        show(outcome)
        log("前台授权：结果 \(outcome)，退出码 \(exitCode)")
        linger = schedule(every: authorizationLinger, repeats: false, #selector(quit))
    }

    private func log(_ text: String) {
        FileHandle.standardError.write(Data(("probe: " + text + "\n").utf8))
    }

    // 三条退出路径（按钮与 Cmd-Q、关窗口、系统要求退出）都带着结果对应的退出码
    @objc private func quit() { exit(exitCode) }

    func windowWillClose(_ notification: Notification) { exit(exitCode) }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply { exit(exitCode) }
}

/// 进入前台授权。不返回：出结果后停留一会儿自己退出，用户也可以随时关掉。
@MainActor
func runForegroundAuthorization() -> Never {
    let app = NSApplication.shared
    let delegate = AuthorizationApp()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    // NSApplication 对 delegate 是弱引用
    withExtendedLifetime(delegate) { app.run() }
    exit(AuthOutcome.pending.exitCode)
}
