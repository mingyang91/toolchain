// websocket.swift — 姿态 WebSocket 出口
//
// 一个只监听 127.0.0.1 的极简 WebSocket 服务端：把每帧姿态当成一条文本消息
// 推给所有连上的客户端，支持多个客户端。只用 Network.framework 与 CryptoKit，
// 不引第三方库。
//
// 协议要点（RFC 6455）：
//   - 握手是 HTTP/1.1 Upgrade，服务端回 Sec-WebSocket-Accept = base64(sha1(key + GUID))；
//   - 服务端 → 客户端的帧不掩码（只有客户端 → 服务端必须掩码）；
//   - 我们只发文本帧，另对 ping 回 pong、对 close 回 close；客户端发来的数据帧忽略。
//
// 这一层是纯传输：内容由调用方给的字符串决定（main.swift 里是姿态 JSON 行）。
// 协议函数（WSProtocol）与网络层分开，便于单独编译做单元验证。

import CryptoKit
import Foundation
import Network

/// RFC 6455 的握手与帧编解码。全是纯函数，不依赖网络，可单独测试。
enum WSProtocol {
    /// RFC 6455 规定的握手 GUID
    static let magicGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    /// Sec-WebSocket-Accept：base64(sha1(clientKey + magicGUID))
    static func acceptKey(for clientKey: String) -> String {
        let digest = Insecure.SHA1.hash(data: Data((clientKey + magicGUID).utf8))
        return Data(digest).base64EncodedString()
    }

    /// 从 HTTP 握手请求里取 Sec-WebSocket-Key。字段名大小写不敏感，值两侧空白去掉。
    static func clientKey(inRequest request: String) -> String? {
        for line in request.split(separator: "\r\n", omittingEmptySubsequences: true) {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[line.startIndex..<colon].trimmingCharacters(in: .whitespaces)
            guard name.caseInsensitiveCompare("Sec-WebSocket-Key") == .orderedSame else { continue }
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            return value.isEmpty ? nil : value
        }
        return nil
    }

    /// 握手成功的响应（101）
    static func handshakeResponse(forKey key: String) -> String {
        "HTTP/1.1 101 Switching Protocols\r\n"
            + "Upgrade: websocket\r\n"
            + "Connection: Upgrade\r\n"
            + "Sec-WebSocket-Accept: \(acceptKey(for: key))\r\n"
            + "\r\n"
    }

    /// 没有 Sec-WebSocket-Key 时的响应（400）
    static func badRequestResponse() -> String {
        "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    }

    /// 文本帧（opcode 1，FIN 置位，不掩码）
    static func textFrame(_ text: String) -> [UInt8] { frame(opcode: 0x1, payload: Array(text.utf8)) }

    /// close 帧（opcode 8），带 2 字节状态码
    static func closeFrame(code: UInt16 = 1000) -> [UInt8] {
        frame(opcode: 0x8, payload: [UInt8(code >> 8), UInt8(code & 0xff)])
    }

    /// pong 帧（opcode 10）
    static func pongFrame(_ payload: [UInt8]) -> [UInt8] { frame(opcode: 0xA, payload: payload) }

    /// 组一个服务端帧：FIN|opcode，长度按 7 位 / 16 位 / 64 位三档，不掩码。
    static func frame(opcode: UInt8, payload: [UInt8]) -> [UInt8] {
        var out: [UInt8] = [0x80 | (opcode & 0x0f)]
        let n = payload.count
        if n < 126 {
            out.append(UInt8(n))
        } else if n <= 0xffff {
            out.append(126)
            out.append(UInt8((n >> 8) & 0xff))
            out.append(UInt8(n & 0xff))
        } else {
            out.append(127)
            var big = UInt64(n).bigEndian
            withUnsafeBytes(of: &big) { out.append(contentsOf: $0) }
        }
        out.append(contentsOf: payload)
        return out
    }

    struct IncomingFrame {
        var fin: Bool
        var rsv: UInt8
        var opcode: UInt8
        var masked: Bool
        var payload: [UInt8]
    }

    /// 按 RFC 6455 校验客户端帧；返回不合规的原因，nil 表示合法。
    /// 这些是接收方 MUST 的动作（5.1 掩码、5.2 RSV 与未知 opcode、5.5 控制帧约束）。
    static func validationError(_ frame: IncomingFrame) -> String? {
        if frame.rsv != 0 { return "RSV 位非零，但没有协商任何扩展" }
        if !frame.masked { return "客户端帧没有掩码" }
        switch frame.opcode {
        case 0x0, 0x1, 0x2, 0x8, 0x9, 0xA:
            break
        default:
            return "未知 opcode \(frame.opcode)"
        }
        if frame.opcode >= 0x8 {
            if !frame.fin { return "控制帧被分片" }
            if frame.payload.count > 125 { return "控制帧负载 \(frame.payload.count) 字节，超过 125" }
        }
        return nil
    }

    /// 回 close 时用的状态码：能回显就回显；1005/1006/1015 这类不允许发出去的码换成 1000。
    static func closeEchoCode(payload: [UInt8]) -> UInt16 {
        guard payload.count >= 2 else { return 1000 }
        let code = UInt16(payload[0]) << 8 | UInt16(payload[1])
        switch code {
        case 0...999, 1005, 1006, 1015: return 1000
        default: return code
        }
    }

    /// 从缓冲里取出一个完整帧；不足一个帧就返回 nil（缓冲原样留着）。
    /// 掩码照 RFC 解开；合规性由 validationError 判定，这里只负责解。
    static func takeFrame(from buffer: inout [UInt8]) -> IncomingFrame? {
        guard buffer.count >= 2 else { return nil }
        let first = buffer[0]
        let fin = (first & 0x80) != 0
        let rsv = (first >> 4) & 0x07
        let opcode = first & 0x0f
        let masked = (buffer[1] & 0x80) != 0
        var length = Int(buffer[1] & 0x7f)
        var offset = 2
        if length == 126 {
            guard buffer.count >= 4 else { return nil }
            length = Int(buffer[2]) << 8 | Int(buffer[3])
            offset = 4
        } else if length == 127 {
            guard buffer.count >= 10 else { return nil }
            var value: UInt64 = 0
            for i in 2..<10 { value = (value << 8) | UInt64(buffer[i]) }
            guard value <= UInt64(Int.max) else {
                buffer.removeAll()
                return nil
            }
            length = Int(value)
            offset = 10
        }
        var maskKey: [UInt8] = []
        if masked {
            guard buffer.count >= offset + 4 else { return nil }
            maskKey = Array(buffer[offset..<(offset + 4)])
            offset += 4
        }
        guard buffer.count >= offset + length else { return nil }
        var payload = Array(buffer[offset..<(offset + length)])
        if masked {
            for i in 0..<payload.count { payload[i] ^= maskKey[i % 4] }
        }
        buffer.removeSubrange(0..<(offset + length))
        return IncomingFrame(fin: fin, rsv: rsv, opcode: opcode, masked: masked, payload: payload)
    }
}

/// 只监听回环地址的 WebSocket 服务端。
/// 线程约定：网络回调都在自己的串行队列上；`clients` 与 `established` 由 lock 保护，
/// 因此主线程可以直接调 `broadcast`。
final class WebSocketServer {
    private final class Client {
        let connection: NWConnection
        var established = false
        var handshakeBuffer: [UInt8] = []
        var frameBuffer: [UInt8] = []
        init(_ connection: NWConnection) { self.connection = connection }
    }

    /// 握手请求头上限：超过就断开，避免被灌内存
    private static let maxHandshakeBytes = 16 * 1024
    /// 客户端不该发数据帧，收到太多也断开
    private static let maxFrameBufferBytes = 1 << 20

    private let port: UInt16
    private let log: (String) -> Void
    private let queue = DispatchQueue(label: "probe.pose.ws")
    private let lock = NSLock()
    private var listener: NWListener? = nil
    private var clients: [ObjectIdentifier: Client] = [:]
    /// start() 等监听器就绪；失败时把原因带回来
    private let readySignal = DispatchSemaphore(value: 0)
    private var startFailure: String? = nil
    private var startSettled = false

    init(port: UInt16, log: @escaping (String) -> Void) {
        self.port = port
        self.log = log
    }

    /// 已经握手完成的客户端数
    var clientCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return clients.values.filter { $0.established }.count
    }

    var url: String { "ws://127.0.0.1:\(port)/" }

    /// 起监听。绑定失败（端口被占等）抛错。
    func start() throws {
        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            throw NSError(domain: "probe", code: 4,
                          userInfo: [NSLocalizedDescriptionKey: "端口 \(port) 不合法"])
        }
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        // 只绑回环：外网接口上不出现这个端口
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: nwPort)
        let listener = try NWListener(using: params)
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                self.settleStart(failure: nil)
                self.log("WebSocket 已监听 \(self.url)")
            case .failed(let error):
                self.settleStart(failure: error.localizedDescription)
                self.log("WebSocket 监听失败：\(error.localizedDescription)")
            case .cancelled:
                self.settleStart(failure: "监听器被取消")
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            self?.accept(connection)
        }
        listener.start(queue: queue)
        self.listener = listener

        // 端口被占这类错误不是从 start() 抛出来的，而是异步进 stateUpdateHandler；
        // 这里等一次就绪，好让调用方立刻知道成没成，而不是悄悄跑一个没有服务端的进程。
        if readySignal.wait(timeout: .now() + 5) == .timedOut {
            listener.cancel()
            self.listener = nil
            throw NSError(domain: "probe", code: 5,
                          userInfo: [NSLocalizedDescriptionKey: "监听 127.0.0.1:\(port) 超时（5 秒内没有就绪）"])
        }
        if let failure = startFailure {
            listener.cancel()
            self.listener = nil
            throw NSError(domain: "probe", code: 5,
                          userInfo: [NSLocalizedDescriptionKey: "监听 127.0.0.1:\(port) 失败：\(failure)"])
        }
    }

    /// 只在第一次状态落定时记一次结果并放行 start()
    private func settleStart(failure: String?) {
        lock.lock()
        defer { lock.unlock() }
        guard !startSettled else { return }
        startSettled = true
        startFailure = failure
        readySignal.signal()
    }

    func stop() {
        lock.lock()
        let open = Array(clients.values)
        clients.removeAll()
        lock.unlock()
        for client in open { client.connection.cancel() }
        listener?.cancel()
        listener = nil
    }

    /// 给所有握手完成的客户端各发一个文本帧。
    func broadcast(_ text: String) {
        let frame = WSProtocol.textFrame(text)
        lock.lock()
        let targets = clients.values.filter { $0.established }
        lock.unlock()
        for client in targets {
            client.connection.send(content: Data(frame), completion: .contentProcessed { [weak self] error in
                if error != nil { self?.drop(client) }
            })
        }
    }

    // MARK: 连接生命周期（都在 queue 上）

    private func accept(_ connection: NWConnection) {
        let client = Client(connection)
        lock.lock()
        clients[ObjectIdentifier(client)] = client
        lock.unlock()
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                self?.receive(client)
            case .failed, .cancelled:
                self?.drop(client)
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private func drop(_ client: Client) {
        lock.lock()
        let removed = clients.removeValue(forKey: ObjectIdentifier(client)) != nil
        lock.unlock()
        guard removed else { return }
        client.connection.cancel()
        if client.established {
            log("WebSocket 客户端断开（还剩 \(clientCount) 个）")
        }
    }

    private func receive(_ client: Client) {
        client.connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) {
            [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty { self.ingest(client, [UInt8](data)) }
            if isComplete || error != nil {
                self.drop(client)
                return
            }
            self.receive(client)
        }
    }

    private func ingest(_ client: Client, _ bytes: [UInt8]) {
        guard !client.established else {
            ingestFrames(client, bytes)
            return
        }
        client.handshakeBuffer.append(contentsOf: bytes)
        guard let headerEnd = Self.headerEnd(in: client.handshakeBuffer) else {
            if client.handshakeBuffer.count > Self.maxHandshakeBytes {
                log("WebSocket 握手头过长，断开")
                drop(client)
            }
            return
        }
        let header = String(decoding: client.handshakeBuffer[0..<headerEnd], as: UTF8.self)
        let rest = Array(client.handshakeBuffer[headerEnd...])
        client.handshakeBuffer.removeAll()
        guard let key = WSProtocol.clientKey(inRequest: header) else {
            log("WebSocket 握手缺少 Sec-WebSocket-Key，回 400")
            sendThenClose(client, WSProtocol.badRequestResponse())
            return
        }
        let response = WSProtocol.handshakeResponse(forKey: key)
        client.connection.send(content: Data(response.utf8), completion: .contentProcessed { [weak self] error in
            guard let self else { return }
            if error != nil {
                self.drop(client)
                return
            }
            self.lock.lock()
            client.established = true
            self.lock.unlock()
            self.log("WebSocket 客户端已连接（现在 \(self.clientCount) 个）：\(self.url)")
            if !rest.isEmpty { self.ingestFrames(client, rest) }
        })
    }

    private func sendThenClose(_ client: Client, _ text: String) {
        client.connection.send(content: Data(text.utf8), completion: .contentProcessed { [weak self] _ in
            self?.drop(client)
        })
    }

    private func ingestFrames(_ client: Client, _ bytes: [UInt8]) {
        client.frameBuffer.append(contentsOf: bytes)
        while let frame = WSProtocol.takeFrame(from: &client.frameBuffer) {
            if let problem = WSProtocol.validationError(frame) {
                log("WebSocket 客户端帧不合规，按 RFC 6455 失败连接：\(problem)")
                failConnection(client, code: 1002)
                return
            }
            switch frame.opcode {
            case 0x8:
                let code = WSProtocol.closeEchoCode(payload: frame.payload)
                client.connection.send(content: Data(WSProtocol.closeFrame(code: code)),
                                      completion: .contentProcessed { [weak self] _ in self?.drop(client) })
                return
            case 0x9:
                client.connection.send(content: Data(WSProtocol.pongFrame(frame.payload)),
                                      completion: .contentProcessed { _ in })
            default:
                break  // 客户端的数据帧不处理：这是个只推不拉的出口
            }
        }
        if client.frameBuffer.count > Self.maxFrameBufferBytes {
            log("WebSocket 客户端发来过多数据，断开")
            drop(client)
        }
    }

    /// 按 RFC 6455 失败连接：回一个 close 帧再断开
    private func failConnection(_ client: Client, code: UInt16) {
        client.connection.send(content: Data(WSProtocol.closeFrame(code: code)),
                              completion: .contentProcessed { [weak self] _ in self?.drop(client) })
    }

    /// 返回头部结束的位置（\r\n\r\n 之后的下标），没有则 nil
    private static func headerEnd(in bytes: [UInt8]) -> Int? {
        guard bytes.count >= 4 else { return nil }
        var i = 0
        while i + 3 < bytes.count {
            if bytes[i] == 0x0d, bytes[i + 1] == 0x0a, bytes[i + 2] == 0x0d, bytes[i + 3] == 0x0a {
                return i + 4
            }
            i += 1
        }
        return nil
    }
}
