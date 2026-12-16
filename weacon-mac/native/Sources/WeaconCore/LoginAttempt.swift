import Foundation

public struct LoginAttempt {
    public let state: String
    public let verifier: String
    public let challenge: String
    public let deadline: Date
    private var consumed = false
    public init(state: String, verifier: String, challenge: String, now: Date = Date()) throws {
        guard Self.validToken(state), Self.validToken(verifier), Self.validToken(challenge) else {
            throw WeaconError.invalid("登录随机凭证无效")
        }
        self.state = state; self.verifier = verifier; self.challenge = challenge
        deadline = now.addingTimeInterval(300)
    }
    public func startURL(policy: PlatformPolicy) -> URL {
        var c = URLComponents(url: policy.endpoint("/api/auth/desktop/start"), resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "state", value: state), URLQueryItem(name: "challenge", value: challenge)]
        return c.url!
    }
    public mutating func cancel() { consumed = true }
    public mutating func redeem(_ callback: URL, now: Date = Date()) throws -> [String: String] {
        guard !consumed, deadline > now else { throw WeaconError.stale }
        guard let c = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              c.scheme == "weacon-desktop", c.host == "auth", c.path == "/callback",
              c.percentEncodedPath == "/callback", c.user == nil, c.password == nil, c.port == nil,
              c.fragment == nil, let items = c.queryItems, items.count == 2,
              Set(items.map(\.name)) == Set(["code", "state"]),
              let code = items.first(where: { $0.name == "code" })?.value, Self.validToken(code),
              let returnedState = items.first(where: { $0.name == "state" })?.value,
              Self.constantTimeEqual(returnedState, state) else { throw WeaconError.invalid("无效的浏览器登录回调") }
        // 在发送 exchange 前消费；丢包也不能重放同一 callback。
        consumed = true
        return ["code": code, "state": state, "verifier": verifier]
    }
    public static func validToken(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil
    }
    public static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var difference: UInt8 = 0
        for index in x.indices { difference |= x[index] ^ y[index] }
        return difference == 0
    }
}

public struct Generation {
    public private(set) var value: UInt64 = 0
    public init() {}
    @discardableResult public mutating func advance() -> UInt64 { value &+= 1; return value }
    public func require(_ captured: UInt64) throws { if captured != value { throw WeaconError.stale } }
}

public struct ShellStatus: Codable, Equatable {
    public enum State: String, Codable { case login, waiting, checking, unbound, connecting, ready, error }
    public var state: State
    public var message: String?
    public init(_ state: State, _ message: String? = nil) { self.state = state; self.message = message }
}

public struct LinkReply: Decodable {
    public let state: String
    public let message: String?
    public let agentId: String?
    public let binding: String?
    public func checked() throws -> ShellStatus {
        guard ["ready", "unbound", "error", "login"].contains(state), (message?.utf8.count ?? 0) <= 4096 else {
            throw WeaconError.invalid("建联助手返回了无效状态")
        }
        if state == "ready" {
            guard let agentId, Identifiers.agent(agentId), let binding, Identifiers.fingerprint(binding) else {
                throw WeaconError.invalid("建联助手缺少设备绑定证据")
            }
        }
        return ShellStatus(ShellStatus.State(rawValue: state)!, message)
    }
}
