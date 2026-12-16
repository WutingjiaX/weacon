import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum WeaconError: Error, LocalizedError, Equatable {
    case invalid(String)
    case login
    case stale
    case broker(BrokerIssue)
    public var errorDescription: String? {
        switch self {
        case .invalid(let message): return message
        case .login: return "会话已过期，请使用系统浏览器重新登录"
        case .stale: return "请求已取消或目标已变化"
        case .broker(let issue): return issue.message
        }
    }
}

public struct PlatformPolicy: Equatable {
    public let base: URL
    public let cookieName: String
    public var cookiePath: String { base.path.isEmpty ? "/" : base.path }
    public init(base: String, cookieName: String = "weacon_session") throws {
        guard let c = URLComponents(string: base), let url = c.url,
              c.scheme == "https", let host = c.host, !host.isEmpty,
              c.user == nil, c.password == nil, c.query == nil, c.fragment == nil,
              c.port == nil || (1...65535).contains(c.port!), !base.hasSuffix("/"),
              url.absoluteString == base, Self.safePath(c.percentEncodedPath),
              cookieName.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil else {
            throw WeaconError.invalid("WeaconURL 或 WeaconCookieName 配置无效")
        }
        self.base = url
        self.cookieName = cookieName
    }
    public func endpoint(_ path: String) -> URL {
        precondition(path.hasPrefix("/") && !path.contains("..") && !path.contains("?") && !path.contains("#"))
        return URL(string: base.absoluteString + path)!
    }
    public func sameOrigin(_ url: URL) -> Bool {
        guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              c.user == nil, c.password == nil else { return false }
        return c.scheme == "https" && c.host?.lowercased() == base.host?.lowercased()
            && (c.port ?? 443) == (base.port ?? 443)
    }
    public func contains(_ url: URL) -> Bool {
        guard sameOrigin(url), let c = URLComponents(url: url, resolvingAgainstBaseURL: false),
              Self.safePath(c.percentEncodedPath) else { return false }
        return base.path.isEmpty || url.path == base.path || url.path.hasPrefix(base.path + "/")
    }
    public func relativePath(_ url: URL) -> String? {
        guard contains(url) else { return nil }
        return String(url.path.dropFirst(base.path.count))
    }
    public func isAuthentication(_ url: URL) -> Bool {
        guard let path = relativePath(url) else { return false }
        return path == "/login" || path.hasPrefix("/login/") || path == "/api/auth" || path.hasPrefix("/api/auth/")
    }
    public func allowsTerminalFrame(_ url: URL, mainFrame: Bool) -> Bool {
        mainFrame && relativePath(url) == "/tasks"
    }
    public func matchesTaskSelection(_ url: URL, task: String) -> Bool {
        guard allowsTerminalFrame(url, mainFrame: true),
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
        let tasks = items.filter { $0.name == "task" }
        return tasks.count == 1 && tasks[0].value == task
    }
    public func matchesTerminalSelection(_ url: URL, task: String, key: String?, chat: String? = nil) -> Bool {
        guard matchesTaskSelection(url, task: task),
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return false }
        let chats = items.filter { $0.name == "chat" }
        guard chats.count <= 1 else { return false }
        if let selected = chats.first?.value, !selected.isEmpty { return selected == (chat ?? key) }
        return chat == nil
    }
    public static func normalizedEnvironment(_ value: String) -> String? {
        // 只去尾斜线，绝不剥掉 basePath、query 或凭据后再比较。
        let trimmed = String(value.reversed().drop(while: { $0 == "/" }).reversed())
        return (try? PlatformPolicy(base: trimmed))?.base.absoluteString
    }
    public static func localShellFrame(_ url: URL, index: URL, mainFrame: Bool) -> Bool {
        guard mainFrame, var actual = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let expected = URLComponents(url: index, resolvingAgainstBaseURL: false),
              actual.scheme == "file", actual.query == nil else { return false }
        actual.fragment = nil
        return actual == expected
    }
    public static func safePath(_ path: String) -> Bool {
        guard !path.contains("%"), !path.contains("\\"), !path.contains("//"),
              !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else { return false }
        return !path.split(separator: "/", omittingEmptySubsequences: false).contains(where: { $0 == "." || $0 == ".." })
    }
}

public struct SessionCredential: Codable, Equatable {
    public let value: String
    public let expires: Date
    public init(value: String, expires: Date) { self.value = value; self.expires = expires }
    public func header(policy: PlatformPolicy, now: Date = Date()) throws -> String {
        guard expires > now, Self.safeValue(value) else { throw WeaconError.login }
        return policy.cookieName + "=" + value
    }
    public static func safeValue(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 16384 && value.unicodeScalars.allSatisfy {
            (0x21...0x7e).contains($0.value) && ![34, 44, 59, 92].contains($0.value)
        }
    }
    public static func exchangeCookie(_ raw: String, policy: PlatformPolicy, now: Date = Date()) throws -> SessionCredential {
        // 不接受 Domain 属性；即便同域，也必须是 host-only 的单一会话 Cookie。
        let parts = raw.split(separator: ";", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        guard let first = parts.first, let eq = first.firstIndex(of: "="),
              String(first[..<eq]) == policy.cookieName else { throw WeaconError.invalid("缺少会话 Cookie") }
        let value = String(first[first.index(after: eq)...])
        var attributes = [String: String]()
        for part in parts.dropFirst() {
            let pair = part.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let name = pair.first, !name.isEmpty else { throw WeaconError.invalid("Cookie 属性无效") }
            let key = name.lowercased()
            guard attributes[key] == nil else { throw WeaconError.invalid("Cookie 属性重复") }
            attributes[key] = pair.count == 2 ? String(pair[1]) : ""
        }
        guard Self.safeValue(value), attributes["secure"] == "", attributes["httponly"] == "",
              attributes["domain"] == nil, attributes["path"] == policy.cookiePath,
              attributes["samesite"]?.lowercased() == "lax", let age = attributes["max-age"].flatMap(Int.init),
              age > 0, age <= 7 * 24 * 3600 else { throw WeaconError.invalid("会话 Cookie 的安全属性不符合协议") }
        _ = try parsedCookie(raw, policy: policy, value: value)
        return SessionCredential(value: value, expires: now.addingTimeInterval(TimeInterval(age)))
    }
    public func webCookie(policy: PlatformPolicy) throws -> HTTPCookie {
        _ = try header(policy: policy)
        // 由 HTTP 解析器设置 HttpOnly；使用保存的绝对过期时间，不能重置 Max-Age 延长会话。
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
        let raw = "\(policy.cookieName)=\(value); Path=\(policy.cookiePath); Expires=\(formatter.string(from: expires)); Secure; HttpOnly; SameSite=Lax"
        let cookie = try Self.parsedCookie(raw, policy: policy, value: value)
        guard let actualExpiry = cookie.expiresDate, actualExpiry > Date(), abs(actualExpiry.timeIntervalSince(expires)) < 1.1 else {
            throw WeaconError.invalid("会话 Cookie 过期时间解析失败")
        }
        return cookie
    }
    private static func parsedCookie(_ raw: String, policy: PlatformPolicy, value: String) throws -> HTTPCookie {
        let cookies = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": raw],
                                         for: policy.endpoint("/api/auth/desktop/exchange"))
        guard cookies.count == 1, let cookie = cookies.first, cookie.name == policy.cookieName,
              cookie.value == value, cookie.domain == policy.base.host, cookie.path == policy.cookiePath,
              cookie.isSecure, cookie.isHTTPOnly else { throw WeaconError.invalid("HTTP 解析器未确认安全会话 Cookie") }
        return cookie
    }
}
