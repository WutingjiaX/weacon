import XCTest
@testable import WeaconCore

final class PolicyTests: XCTestCase {
    func testBasePathAndOrigin() throws {
        let policy = try PlatformPolicy(base: "https://example.test/weacon")
        XCTAssertEqual(policy.endpoint("/tasks").absoluteString, "https://example.test/weacon/tasks")
        XCTAssertTrue(policy.contains(URL(string: "https://example.test/weacon/tasks?task=a")!))
        for base in ["http://example.test/weacon", "https://u:p@example.test/weacon", "https://example.test/weacon/",
                     "https://example.test/weacon?x=1", "https://example.test/a/../weacon", "https://example.test/%62eacon",
                     "https://example.test:0/weacon"] {
            XCTAssertThrowsError(try PlatformPolicy(base: base), base)
        }
        for path in ["https://other.test/weacon/tasks", "https://example.test/weacon2/tasks", "https://example.test/tasks",
                     "https://example.test/weacon/%2e%2e/tasks", "https://example.test:444/weacon/tasks"] {
            XCTAssertFalse(policy.contains(URL(string: path)!), path)
        }
        XCTAssertFalse(policy.allowsTerminalFrame(policy.endpoint("/tasks"), mainFrame: false))
        XCTAssertFalse(policy.allowsTerminalFrame(policy.endpoint("/devbox"), mainFrame: true))
        XCTAssertTrue(policy.isAuthentication(policy.endpoint("/api/auth/sso/login")))
        XCTAssertEqual(try PlatformPolicy(base: "https://example.test").cookiePath, "/")
    }
    func testLocalReactHashRouteAndSelectedTask() throws {
        let index = URL(fileURLWithPath: "/Applications/Weacon.app/Contents/Resources/shell/index.html")
        XCTAssertTrue(PlatformPolicy.localShellFrame(index, index: index, mainFrame: true))
        XCTAssertTrue(PlatformPolicy.localShellFrame(URL(string: index.absoluteString + "#/pages/start/index")!, index: index, mainFrame: true))
        for suffix in ["#/other", "#/pages/start/index?op=connect", "#arbitrary-fragment"] {
            XCTAssertTrue(PlatformPolicy.localShellFrame(URL(string: index.absoluteString + suffix)!, index: index, mainFrame: true))
        }
        for suffix in ["?op=connect", "?op=connect#/pages/start/index"] {
            XCTAssertFalse(PlatformPolicy.localShellFrame(URL(string: index.absoluteString + suffix)!, index: index, mainFrame: true))
        }
        XCTAssertFalse(PlatformPolicy.localShellFrame(index, index: index, mainFrame: false))
        XCTAssertFalse(PlatformPolicy.localShellFrame(index.deletingLastPathComponent().appendingPathComponent("other.html"), index: index, mainFrame: true))
        let policy = try PlatformPolicy(base: "https://example.test/weacon")
        XCTAssertTrue(policy.matchesTaskSelection(URL(string: "https://example.test/weacon/tasks?task=task_1")!, task: "task_1"))
        XCTAssertFalse(policy.matchesTaskSelection(URL(string: "https://example.test/weacon/tasks?task=task_1&task=task_2")!, task: "task_1"))
        XCTAssertFalse(policy.matchesTaskSelection(URL(string: "https://example.test/weacon/tasks?task=task_2")!, task: "task_1"))
        let selected = URL(string: "https://example.test/weacon/tasks?task=task_1&chat=chat_1")!
        XCTAssertTrue(policy.matchesTerminalSelection(selected, task: "task_1", key: "chat_1"))
        XCTAssertFalse(policy.matchesTerminalSelection(selected, task: "task_1", key: "chat_2"))
        XCTAssertTrue(policy.matchesTerminalSelection(selected, task: "task_1", key: "request", chat: "chat_1"))
    }
    func testCookieSecurityAndExpiry() throws {
        let policy = try PlatformPolicy(base: "https://example.test/weacon")
        let now = Date(timeIntervalSince1970: 1000)
        let raw = "weacon_session=abc.def; Path=/weacon; Max-Age=604800; Secure; HttpOnly; SameSite=Lax"
        let cookie = try SessionCredential.exchangeCookie(raw, policy: policy, now: now)
        XCTAssertEqual(try cookie.header(policy: policy, now: now), "weacon_session=abc.def")
        XCTAssertThrowsError(try cookie.header(policy: policy, now: now.addingTimeInterval(604800)))
        for bad in [raw.replacingOccurrences(of: "; Secure", with: ""), raw.replacingOccurrences(of: "; HttpOnly", with: ""),
                    raw + "; Domain=example.test", raw + "; Path=/weacon", raw.replacingOccurrences(of: "/weacon", with: "/"),
                    raw.replacingOccurrences(of: "604800", with: "604801"), raw.replacingOccurrences(of: "604800", with: "0"),
                    raw.replacingOccurrences(of: "abc.def", with: "bad\r\nX: injected"),
                    raw.replacingOccurrences(of: "weacon_session", with: "other_session")] {
            XCTAssertThrowsError(try SessionCredential.exchangeCookie(bad, policy: policy, now: now), bad)
        }
        XCTAssertFalse(SessionCredential.safeValue("abc;def"))
        XCTAssertFalse(SessionCredential.safeValue("abc def"))
        let current = SessionCredential(value: "abc.def", expires: Date().addingTimeInterval(3600))
        let webCookie = try current.webCookie(policy: policy)
        XCTAssertTrue(webCookie.isSecure)
        XCTAssertTrue(webCookie.isHTTPOnly)
        XCTAssertEqual(webCookie.path, "/weacon")
        XCTAssertEqual(webCookie.domain, "example.test")
        XCTAssertLessThan(abs(try XCTUnwrap(webCookie.expiresDate).timeIntervalSince(current.expires)), 1.1)
        let rootPolicy = try PlatformPolicy(base: "https://example.test")
        XCTAssertEqual(try current.webCookie(policy: rootPolicy).path, "/")
        XCTAssertThrowsError(try SessionCredential.exchangeCookie(raw + ", other=value", policy: policy, now: now))
    }
    func testPKCESingleUseCancelAndCallback() throws {
        let token = String(repeating: "a", count: 43)
        let code = String(repeating: "b", count: 43)
        let now = Date(timeIntervalSince1970: 1000)
        var attempt = try LoginAttempt(state: token, verifier: token, challenge: token, now: now)
        let callback = URL(string: "weacon-desktop://auth/callback?code=\(code)&state=\(token)")!
        for bad in ["weacon-desktop://auth/callback?code=\(code)&state=\(code)",
                    "weacon-desktop://auth/callback?code=\(code)&state=\(token)&state=\(token)",
                    "weacon-desktop://auth/callback?code=\(code)&state=\(token)#extra",
                    "weacon-desktop://auth:12/callback?code=\(code)&state=\(token)",
                    "weacon-desktop://auth/other?code=\(code)&state=\(token)"] {
            XCTAssertThrowsError(try attempt.redeem(URL(string: bad)!, now: now))
        }
        XCTAssertEqual(try attempt.redeem(callback, now: now)["verifier"], token)
        XCTAssertThrowsError(try attempt.redeem(callback, now: now))
        var cancelled = try LoginAttempt(state: token, verifier: token, challenge: token, now: now)
        cancelled.cancel()
        XCTAssertThrowsError(try cancelled.redeem(callback, now: now))
        var expired = try LoginAttempt(state: token, verifier: token, challenge: token, now: now)
        XCTAssertThrowsError(try expired.redeem(callback, now: now.addingTimeInterval(300)))
        XCTAssertTrue(attempt.startURL(policy: try PlatformPolicy(base: "https://example.test/weacon")).absoluteString.contains("challenge="))
    }
    func testLateGenerationCannotMutate() throws {
        var generation = Generation()
        let old = generation.advance()
        generation.advance()
        XCTAssertThrowsError(try generation.require(old))
        XCTAssertNoThrow(try generation.require(generation.value))
    }
}
