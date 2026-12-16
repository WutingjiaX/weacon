import Foundation
import CoreFoundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif

public enum Identifiers {
    public static func uuid(_ value: String) -> Bool {
        value.range(of: #"^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$"#, options: .regularExpression) != nil
    }
    public static func agent(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z0-9_-]{1,64}$"#, options: .regularExpression) != nil
    }
    public static func task(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z0-9_-]{1,64}$"#, options: .regularExpression) != nil
    }
    public static func fingerprint(_ value: String) -> Bool {
        value.range(of: #"^[a-f0-9]{64}$"#, options: .regularExpression) != nil
    }
}
public struct TerminalStart: Equatable {
    public let taskId: String
    public let provider: String
    public let requestId: String
    public let repo: String?
    public let chatId: String?
    public var key: String { chatId ?? requestId }
    public var payload: [String: String] {
        var result = ["provider": provider, "requestId": requestId]
        if let repo { result["repo"] = repo }
        if let chatId { result["chatId"] = chatId }
        return result
    }
    public init(_ body: [String: Any]) throws {
        try DesktopMessage.validate(body, keys: ["v", "op", "taskId", "provider", "requestId", "repo", "chatId"])
        guard let taskId = body["taskId"] as? String, Identifiers.task(taskId),
              let provider = body["provider"] as? String, ["codex", "claude-code"].contains(provider),
              let requestId = body["requestId"] as? String, Identifiers.uuid(requestId) else {
            throw WeaconError.invalid("无效的原生终端目标")
        }
        let repo = body["repo"] as? String
        let chatId = body["chatId"] as? String
        guard body["repo"] == nil || repo != nil, body["chatId"] == nil || chatId != nil,
              repo == nil || (!repo!.isEmpty && repo!.count <= 255 && !repo!.contains("/") && !repo!.contains("\\")
                && repo != "." && repo != ".." && !repo!.unicodeScalars.contains(where: { $0.value < 32 })),
              chatId == nil || Identifiers.uuid(chatId!), repo == nil || chatId == nil else {
            throw WeaconError.invalid("仓库或续接会话参数无效")
        }
        self.taskId = taskId; self.provider = provider; self.requestId = requestId; self.repo = repo; self.chatId = chatId
    }
}
public enum DesktopMessage {
    public static func validate(_ body: [String: Any], keys: Set<String>) throws {
        guard let version = body["v"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == 1,
              body["op"] is String, Set(body.keys).isSubset(of: keys) else {
            throw WeaconError.invalid("网页消息不符合 weaconDesktop v1")
        }
    }
    public static func target(_ body: [String: Any]) throws -> (String, String) {
        guard let task = body["taskId"] as? String, Identifiers.task(task),
              let key = body["key"] as? String, Identifiers.uuid(key) else { throw WeaconError.invalid("终端选择无效") }
        return (task, key)
    }
    public static func number(_ value: Any?) -> Double? {
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
        return n.doubleValue
    }
}
public struct TerminalLayout: Equatable {
    public let taskId: String
    public let key: String
    public let viewportWidth: Double
    public let viewportHeight: Double
    public let rect: CGRect?
    public init(_ body: [String: Any]) throws {
        try DesktopMessage.validate(body, keys: ["v", "op", "taskId", "key", "width", "height", "rect"])
        (taskId, key) = try DesktopMessage.target(body)
        guard let width = DesktopMessage.number(body["width"]), let height = DesktopMessage.number(body["height"]),
              width > 0, height > 0, width <= 32768, height <= 32768 else { throw WeaconError.invalid("网页视口无效") }
        viewportWidth = width; viewportHeight = height
        if body["rect"] is NSNull { rect = nil; return }
        guard let r = body["rect"] as? [String: Any], Set(r.keys) == Set(["x", "y", "w", "h"]),
              let x = DesktopMessage.number(r["x"]), let y = DesktopMessage.number(r["y"]),
              let w = DesktopMessage.number(r["w"]), let h = DesktopMessage.number(r["h"]),
              x >= 0, y >= 0, w >= 0, h >= 0, x + w <= width + 0.5, y + h <= height + 0.5 else {
            throw WeaconError.invalid("原生终端几何无效")
        }
        rect = w >= 40 && h >= 40 ? CGRect(x: x, y: y, width: w, height: h) : nil
    }
    public func nativeRect(viewSize: CGSize) -> CGRect? {
        guard let rect, viewSize.width > 0, viewSize.height > 0,
              abs(viewSize.width - viewportWidth) <= 2, abs(viewSize.height - viewportHeight) <= 2 else { return nil }
        return CGRect(x: rect.minX, y: viewSize.height - rect.maxY, width: rect.width, height: rect.height)
    }
}

public struct DeviceIdentity: Equatable {
    public let owner: String
    public let agentId: String
    public let binding: String
    public let environment: String
    public init(owner: String, agentId: String, binding: String, environment: String) throws {
        guard !owner.isEmpty, owner.utf8.count <= 1024, Identifiers.agent(agentId), Identifiers.fingerprint(binding) else {
            throw WeaconError.invalid("设备身份无效")
        }
        _ = try PlatformPolicy(base: environment)
        self.owner = owner; self.agentId = agentId; self.binding = binding; self.environment = environment
    }
}
public struct BrokerControl: Codable, Equatable {
    public let url: String
    public let token: String
    public let pid: Int32
    public let transport: String?
    public let weaconUrl: String?
    public let bindingFingerprint: String?
    public func validate(identity: DeviceIdentity) throws {
        guard url.range(of: #"^http://127\.0\.0\.1:[1-9][0-9]{0,4}$"#, options: .regularExpression) != nil,
              let port = URLComponents(string: url)?.port, (1...65535).contains(port),
              LoginAttempt.validToken(token), pid > 1, transport == "reverse-ws",
              weaconUrl.flatMap(PlatformPolicy.normalizedEnvironment) == identity.environment, bindingFingerprint == identity.binding else {
            throw WeaconError.invalid("回环 broker 的地址、环境或设备绑定不匹配")
        }
    }
}
public struct BrokerStatus: Decodable {
    public let ok: Bool
    public let version: Int
    public let desktopTerminal: Bool
    public let connected: Bool
    public let ownerSsoId: String?
    public let bindingRejected: Bool
    public let agentId: String
    public let environment: String
    public let binding: String
    public let available: Bool
    public func validate(identity: DeviceIdentity) throws {
        guard ok, version == 1, desktopTerminal, connected, !bindingRejected, available,
              ownerSsoId == identity.owner, agentId == identity.agentId,
              PlatformPolicy.normalizedEnvironment(environment) == identity.environment, binding == identity.binding else {
            throw WeaconError.invalid("本机 broker 未确认当前账号、设备、平台和终端权限")
        }
    }
}
public struct LaunchReceipt: Decodable {
    public let ok: Bool
    public let requestId: String
    public let phase: String
    public let chatId: String?
    public let error: String?
    public let agentId: String?
    public let grant: String?
    public func validate(start: TerminalStart, identity: DeviceIdentity, initial: Bool) throws {
        guard ok, requestId == start.requestId, ["authorized", "waiting", "registered", "closed"].contains(phase),
              chatId == nil || Identifiers.uuid(chatId!),
              start.chatId == nil || chatId == nil || chatId == start.chatId,
              !initial || agentId == identity.agentId,
              phase != "registered" || chatId != nil,
              !initial || phase != "authorized" || (grant.map(LoginAttempt.validToken) == true) else {
            throw WeaconError.invalid("平台终端回执身份或状态不匹配")
        }
    }
}
public struct TerminalPrepared: Decodable {
    public let ok: Bool
    public let cwd: String
    public let ticket: String
    public let taskId: String
    public let provider: String
    public let binding: String
    public let node: String
    public let wrapper: String
    public func validate(start: TerminalStart, identity: DeviceIdentity) throws {
        guard ok, taskId == start.taskId, provider == start.provider, binding == identity.binding,
              LoginAttempt.validToken(ticket), Self.absolute(cwd), Self.absolute(node), Self.absolute(wrapper),
              URL(fileURLWithPath: node).lastPathComponent == "node",
              wrapper.hasSuffix("/dist/cli.js") else { throw WeaconError.invalid("broker 启动参数来源或身份无效") }
    }
    public static func absolute(_ path: String) -> Bool {
        path.hasPrefix("/") && !path.contains("\0") && PlatformPolicy.safePath(path)
    }
}
