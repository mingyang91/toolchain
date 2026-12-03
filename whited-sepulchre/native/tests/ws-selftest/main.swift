// ws-selftest/main.swift — WebSocket 出口的单元与端到端自检
//
// 编译（在 native/ 下）：
//   ./build.sh selftest
// 等价于：
//   swiftc -O -target arm64-apple-macosx14.0 -o build/ws-selftest \
//     websocket.swift tests/ws-selftest/main.swift
// 运行：
//   ./build/ws-selftest
//
// 不碰 CoreMotion、不出声：只测 websocket.swift 里的握手、帧编解码，以及
// 真的起一个监听 127.0.0.1 的服务端，用两个原始 TCP 客户端走完整握手收帧。

import Foundation
import Network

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

func hex(_ bytes: [UInt8]) -> String { bytes.map { String(format: "%02x", $0) }.joined() }

/// 测试侧独立实现的「客户端帧」：带掩码，用来验证服务端的解析（与 WSProtocol.frame 不同路径）
func maskedFrame(opcode: UInt8, payload: [UInt8], mask: [UInt8] = [0x11, 0x22, 0x33, 0x44],
                 fin: Bool = true, rsv: UInt8 = 0) -> [UInt8] {
    var out: [UInt8] = [(fin ? 0x80 : 0x00) | ((rsv & 0x07) << 4) | (opcode & 0x0f)]
    let n = payload.count
    if n < 126 {
        out.append(0x80 | UInt8(n))
    } else if n <= 0xffff {
        out.append(0x80 | 126)
        out.append(UInt8(n >> 8))
        out.append(UInt8(n & 0xff))
    } else {
        out.append(0x80 | 127)
        var value = UInt64(n).bigEndian
        withUnsafeBytes(of: &value) { out.append(contentsOf: $0) }
    }
    out.append(contentsOf: mask)
    var masked = payload
    for i in 0..<masked.count { masked[i] ^= mask[i % 4] }
    out.append(contentsOf: masked)
    return out
}

// MARK: - 1. 纯协议函数

print("== 握手与帧编码（纯函数） ==")

// RFC 6455 §1.3 的官方例子
let rfcKey = "dGhlIHNhbXBsZSBub25jZQ=="
let rfcAccept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
check("acceptKey 复现 RFC 6455 例子", WSProtocol.acceptKey(for: rfcKey) == rfcAccept,
      "得到 \(WSProtocol.acceptKey(for: rfcKey))")

check("clientKey 解析普通请求头",
      WSProtocol.clientKey(inRequest: "GET / HTTP/1.1\r\nHost: x\r\nSec-WebSocket-Key: abc123\r\n\r\n") == "abc123")
check("clientKey 字段名大小写不敏感",
      WSProtocol.clientKey(inRequest: "GET / HTTP/1.1\r\nsec-websocket-key: abc123\r\n\r\n") == "abc123")
check("clientKey 去掉值两侧空白",
      WSProtocol.clientKey(inRequest: "GET / HTTP/1.1\r\nSec-WebSocket-Key:   abc123  \r\n\r\n") == "abc123")
check("clientKey 缺字段时返回 nil",
      WSProtocol.clientKey(inRequest: "GET / HTTP/1.1\r\nHost: x\r\n\r\n") == nil)
check("clientKey 空值返回 nil",
      WSProtocol.clientKey(inRequest: "Sec-WebSocket-Key: \r\n\r\n") == nil)

let handshake = WSProtocol.handshakeResponse(forKey: rfcKey)
check("101 响应含 Upgrade/Connection/Accept 三项",
      handshake.hasPrefix("HTTP/1.1 101 Switching Protocols\r\n")
          && handshake.contains("Upgrade: websocket\r\n")
          && handshake.contains("Connection: Upgrade\r\n")
          && handshake.contains("Sec-WebSocket-Accept: \(rfcAccept)\r\n")
          && handshake.hasSuffix("\r\n\r\n"))

// 长度分档：<126 / 126..65535 / >65535
let short = WSProtocol.textFrame("hi")
check("短帧：FIN+opcode 1，长度 2", hex(short) == "81026869", hex(short))

let at125 = WSProtocol.textFrame(String(repeating: "a", count: 125))
check("125 字节仍用 7 位长度", at125[0] == 0x81 && at125[1] == 125 && at125.count == 127,
      hex(Array(at125.prefix(3))))

let at126 = WSProtocol.textFrame(String(repeating: "a", count: 126))
check("126 字节切到 16 位长度", hex(Array(at126.prefix(4))) == "817e007e", hex(Array(at126.prefix(4))))
check("126 字节帧总长 = 4 + 126", at126.count == 130, "\(at126.count)")

let at65535 = WSProtocol.textFrame(String(repeating: "a", count: 65535))
check("65535 字节用 16 位长度", hex(Array(at65535.prefix(4))) == "817effff", hex(Array(at65535.prefix(4))))

let at65536 = WSProtocol.textFrame(String(repeating: "a", count: 65536))
check("65536 字节切到 64 位长度",
      hex(Array(at65536.prefix(10))) == "817f0000000000010000", hex(Array(at65536.prefix(10))))

check("close 帧 = 0x88 0x02 + 状态码 1000",
      hex(WSProtocol.closeFrame()) == "880203e8", hex(WSProtocol.closeFrame()))
check("pong 帧回显 ping 负载",
      hex(WSProtocol.pongFrame([0x68, 0x69])) == "8a026869", hex(WSProtocol.pongFrame([0x68, 0x69])))

// 解析：掩码帧、分片到达、多帧拼接
var buffer: [UInt8] = []
check("空缓冲取不出帧", WSProtocol.takeFrame(from: &buffer) == nil)

buffer = maskedFrame(opcode: 0x9, payload: [0x68, 0x69])
let ping = WSProtocol.takeFrame(from: &buffer)
check("解析掩码 ping 并解掩码", ping?.opcode == 0x9 && ping?.payload == [0x68, 0x69],
      ping.map { "opcode \($0.opcode) payload \(hex($0.payload))" } ?? "nil")
check("取走后缓冲清空", buffer.isEmpty)

let longPayload = (0..<300).map { UInt8($0 % 251) }
let longFrame = maskedFrame(opcode: 0x1, payload: longPayload)
buffer = Array(longFrame.prefix(10))
check("半截帧返回 nil 且缓冲不动",
      WSProtocol.takeFrame(from: &buffer) == nil && buffer.count == 10)
buffer.append(contentsOf: longFrame.dropFirst(10))
let parsedLong = WSProtocol.takeFrame(from: &buffer)
check("补齐后解析 300 字节掩码帧", parsedLong?.payload == longPayload,
      parsedLong.map { "\($0.payload.count) 字节" } ?? "nil")

buffer = maskedFrame(opcode: 0x1, payload: [1]) + maskedFrame(opcode: 0x1, payload: [2, 3])
let first = WSProtocol.takeFrame(from: &buffer)
let second = WSProtocol.takeFrame(from: &buffer)
check("一次缓冲里的两帧按序取出", first?.payload == [1] && second?.payload == [2, 3])

buffer = [0x81, 0x02, 0x61, 0x62]  // 未掩码（客户端不该这么发），解析仍应正常
let unmasked = WSProtocol.takeFrame(from: &buffer)
check("未掩码帧也能解析", unmasked?.payload == [0x61, 0x62])

// 帧的合规性判定（RFC 6455 里接收方 MUST 的那些）
func checkFrame(_ name: String, _ bytes: [UInt8], shouldBeValid: Bool) {
    var probe = bytes
    guard let frame = WSProtocol.takeFrame(from: &probe) else {
        check(name, false, "解析不出帧")
        return
    }
    let problem = WSProtocol.validationError(frame)
    check(name, (problem == nil) == shouldBeValid, problem ?? "（判定为合法）")
}

checkFrame("合规的掩码 ping 通过", maskedFrame(opcode: 0x9, payload: [0x68]), shouldBeValid: true)
checkFrame("掩码的文本数据帧合规", maskedFrame(opcode: 0x1, payload: [0x61]), shouldBeValid: true)
checkFrame("未掩码帧不合规", [0x89, 0x00], shouldBeValid: false)
checkFrame("RSV1 非零不合规", maskedFrame(opcode: 0x1, payload: [0x61], rsv: 1), shouldBeValid: false)
checkFrame("未知 opcode 0x3 不合规", maskedFrame(opcode: 0x3, payload: [0x61]), shouldBeValid: false)
checkFrame("被分片的控制帧不合规", maskedFrame(opcode: 0x9, payload: [], fin: false), shouldBeValid: false)
checkFrame("控制帧负载 126 字节不合规",
           maskedFrame(opcode: 0x9, payload: [UInt8](repeating: 0x61, count: 126)), shouldBeValid: false)

check("close 回码回显 1001", WSProtocol.closeEchoCode(payload: [0x03, 0xe9]) == 1001,
      "\(WSProtocol.closeEchoCode(payload: [0x03, 0xe9]))")
check("close 回码：空负载用 1000", WSProtocol.closeEchoCode(payload: []) == 1000,
      "\(WSProtocol.closeEchoCode(payload: []))")
check("close 回码：1005 不能发出去，换成 1000", WSProtocol.closeEchoCode(payload: [0x03, 0xed]) == 1000,
      "\(WSProtocol.closeEchoCode(payload: [0x03, 0xed]))")

// MARK: - 2. 真的起服务端

print("")
print("== 服务端端到端（回环，真实 TCP） ==")

let port: UInt16 = 18765
let listenerReady = DispatchSemaphore(value: 0)
let server = WebSocketServer(port: port, log: { line in
    print("[server] \(line)")
    if line.contains("已监听") { listenerReady.signal() }
})

do {
    try server.start()
} catch {
    check("监听器起得来", false, error.localizedDescription)
    print("")
    print("\(checks) 项检查，\(failures) 项失败")
    exit(1)
}
check("监听器起得来（端口 \(port)）", listenerReady.wait(timeout: .now() + 5) == .success)

// 端口被占时 start() 必须报错，而不是悄悄跑一个没有服务端的进程
let conflict = WebSocketServer(port: port, log: { _ in })
do {
    try conflict.start()
    check("同端口再起一个服务端应当失败", false, "居然起来了")
    conflict.stop()
} catch {
    check("同端口再起一个服务端会报错", true, error.localizedDescription)
    print("      错误原文：\(error.localizedDescription)")
}

/// 原始 TCP 客户端：只做握手与收字节，不解析帧
final class RawClient {
    let connection: NWConnection
    private let queue = DispatchQueue(label: "selftest.client")
    private let lock = NSLock()
    private var buffer: [UInt8] = []
    private let arrived = DispatchSemaphore(value: 0)

    init(port: UInt16) {
        connection = NWConnection(host: .ipv4(.loopback),
                                  port: NWEndpoint.Port(rawValue: port)!,
                                  using: .tcp)
    }

    func start() {
        connection.stateUpdateHandler = { [weak self] state in
            if case .ready = state { self?.pump() }
        }
        connection.start(queue: queue)
    }

    private func pump() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) {
            [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                self.lock.lock()
                self.buffer.append(contentsOf: data)
                self.lock.unlock()
                self.arrived.signal()
            }
            if isComplete || error != nil { return }
            self.pump()
        }
    }

    func send(_ bytes: [UInt8]) {
        connection.send(content: Data(bytes), completion: .contentProcessed { _ in })
    }

    /// 等到缓冲里至少有 n 字节，返回全部已到字节（不清空）
    func peek(atLeast n: Int, timeout: Double) -> [UInt8] {
        let deadline = Date().addingTimeInterval(timeout)
        while true {
            lock.lock()
            let snapshot = buffer
            lock.unlock()
            if snapshot.count >= n { return snapshot }
            let remaining = deadline.timeIntervalSinceNow
            if remaining <= 0 { return snapshot }
            _ = arrived.wait(timeout: .now() + remaining)
        }
    }

    func takeAll() -> [UInt8] {
        lock.lock()
        defer { lock.unlock() }
        let snapshot = buffer
        buffer.removeAll()
        return snapshot
    }
}

func handshakeRequest(key: String) -> [UInt8] {
    Array(("GET /pose HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n"
           + "Upgrade: websocket\r\nConnection: Upgrade\r\n"
           + "Sec-WebSocket-Key: \(key)\r\nSec-WebSocket-Version: 13\r\n\r\n").utf8)
}

let clientA = RawClient(port: port)
clientA.start()
clientA.send(handshakeRequest(key: rfcKey))
let responseA = clientA.peek(atLeast: 1, timeout: 5)
let responseAText = String(decoding: responseA, as: UTF8.self)
check("客户端 A 收到 101 且 Accept 正确",
      responseAText.hasPrefix("HTTP/1.1 101 Switching Protocols")
          && responseAText.contains("Sec-WebSocket-Accept: \(rfcAccept)\r\n"),
      responseAText.replacingOccurrences(of: "\r\n", with: "\\r\\n"))

let clientB = RawClient(port: port)
clientB.start()
clientB.send(handshakeRequest(key: "AAAAAAAAAAAAAAAAAAAAAA=="))
let responseB = clientB.peek(atLeast: 1, timeout: 5)
check("客户端 B 也握手成功（多客户端）",
      String(decoding: responseB, as: UTF8.self).hasPrefix("HTTP/1.1 101"),
      String(decoding: responseB, as: UTF8.self).replacingOccurrences(of: "\r\n", with: "\\r\\n"))

let countDeadline = Date().addingTimeInterval(5)
while server.clientCount < 2 && countDeadline.timeIntervalSinceNow > 0 {
    usleep(20_000)
}
check("服务端记到 2 个已连接客户端", server.clientCount == 2, "clientCount = \(server.clientCount)")

// 广播一帧，两个客户端都应收到同样的字节
let payloadLine = "{\"seq\":7,\"t\":0.123,\"q\":[1.000000,0.000000,0.000000,0.000000],\"yaw\":1.50,\"pitch\":0.00,\"roll\":0.00}\n"
let expectedFrame = WSProtocol.textFrame(payloadLine)
_ = clientA.takeAll()
_ = clientB.takeAll()
server.broadcast(payloadLine)

let gotA = clientA.peek(atLeast: expectedFrame.count, timeout: 5)
check("客户端 A 收到的帧与编码一致（含结尾换行）",
      gotA == expectedFrame, "收到 \(hex(Array(gotA.prefix(16))))… 长度 \(gotA.count)，期望长度 \(expectedFrame.count)")

let gotB = clientB.peek(atLeast: expectedFrame.count, timeout: 5)
check("客户端 B 收到同一帧", gotB == expectedFrame, "长度 \(gotB.count)")

// 解回负载，确认就是那条 JSON
var frameBuffer = gotA
let decoded = WSProtocol.takeFrame(from: &frameBuffer)
check("帧负载解回原 JSON 行",
      decoded?.opcode == 0x1 && decoded.map { String(decoding: $0.payload, as: UTF8.self) } == payloadLine,
      decoded.map { String(decoding: $0.payload, as: UTF8.self) } ?? "nil")

// ping → pong
_ = clientA.takeAll()
clientA.send(maskedFrame(opcode: 0x9, payload: [0x68, 0x69]))
let pongBytes = clientA.peek(atLeast: 4, timeout: 5)
check("ping 得到 pong", hex(pongBytes) == "8a026869", hex(pongBytes))

// close → 服务端回 close 并断开
_ = clientB.takeAll()
clientB.send(maskedFrame(opcode: 0x8, payload: [0x03, 0xe8]))
let closeBack = clientB.peek(atLeast: 2, timeout: 5)
check("close 得到 close 回应", hex(closeBack) == "880203e8", hex(closeBack))

let dropDeadline = Date().addingTimeInterval(5)
while server.clientCount > 1 && dropDeadline.timeIntervalSinceNow > 0 {
    usleep(20_000)
}
check("断开后客户端数回落", server.clientCount == 1, "clientCount = \(server.clientCount)")

// 非 WebSocket 请求应回 400
let clientC = RawClient(port: port)
clientC.start()
clientC.send(Array("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".utf8))
let responseC = String(decoding: clientC.peek(atLeast: 1, timeout: 5), as: UTF8.self)
check("没有 Sec-WebSocket-Key 的请求回 400", responseC.hasPrefix("HTTP/1.1 400"), responseC)

// 握手之后收到不合规的帧，服务端必须按 RFC 6455 失败连接（回 close 1002 再断开）
func openClient() -> RawClient {
    let c = RawClient(port: port)
    c.start()
    c.send(handshakeRequest(key: rfcKey))
    let deadline = Date().addingTimeInterval(5)
    while Date() < deadline {
        if String(decoding: c.peek(atLeast: 1, timeout: 1), as: UTF8.self).contains("\r\n\r\n") { break }
    }
    _ = c.takeAll()
    return c
}

func checkProtocolClose(_ name: String, frame bytes: [UInt8]) {
    let c = openClient()
    c.send(bytes)
    let got = c.peek(atLeast: 4, timeout: 5)
    check(name, hex(got).hasPrefix("880203ea"), "收到 \(hex(got))")
}

checkProtocolClose("未掩码帧 → close 1002", frame: [0x89, 0x00])
checkProtocolClose("RSV1 帧 → close 1002", frame: maskedFrame(opcode: 0x1, payload: [0x61], rsv: 1))
checkProtocolClose("未知 opcode 0x3 → close 1002", frame: maskedFrame(opcode: 0x3, payload: [0x61]))
checkProtocolClose("分片控制帧 → close 1002", frame: maskedFrame(opcode: 0x9, payload: [], fin: false))

let echoClient = openClient()
echoClient.send(maskedFrame(opcode: 0x8, payload: [0x03, 0xe9]))  // 1001
let echoBytes = echoClient.peek(atLeast: 4, timeout: 5)
check("close 回显收到的 1001（88 02 03 e9）", hex(echoBytes).hasPrefix("880203e9"), hex(echoBytes))

// MARK: - 3. 只监听回环

print("")
print("== 绑定地址 ==")

let lsof = Process()
lsof.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
lsof.arguments = ["-nP", "-iTCP:\(port)", "-sTCP:LISTEN"]
let pipe = Pipe()
lsof.standardOutput = pipe
lsof.standardError = pipe
do {
    try lsof.run()
    lsof.waitUntilExit()
    let text = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    print(text.trimmingCharacters(in: .whitespacesAndNewlines))
    check("lsof 显示只绑在 127.0.0.1", text.contains("127.0.0.1:\(port)") && !text.contains("*:\(port)"),
          text.trimmingCharacters(in: .whitespacesAndNewlines))
} catch {
    check("lsof 跑得起来", false, error.localizedDescription)
}

server.stop()

print("")
print("\(checks) 项检查，\(failures) 项失败")
exit(failures == 0 ? 0 : 1)
