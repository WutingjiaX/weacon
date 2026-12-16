#if os(macOS)
import AppKit
import WebKit
import XCTest
import WeaconCore

final class WebKitTests: XCTestCase {
    // Exercise the actual WebKit cookie conversion used between the native
    // exchange and the first /tasks navigation. Never read the user's store.
    @MainActor func testEphemeralWorkspaceAcceptsOnlyTheAppSession() async throws {
        _ = NSApplication.shared
        let policy = try PlatformPolicy(base: "https://platform.example.test/test-prefix")
        let login = try SessionCredential.exchangeCookie(
            "weacon_session=test.app.session; Path=/test-prefix; HttpOnly; Secure; Max-Age=600; SameSite=Lax",
            policy: policy)
        let workspace = WKWebsiteDataStore.nonPersistent()
        let shell = WKWebsiteDataStore.nonPersistent()
        let store = workspace.httpCookieStore
        let cookie = try login.webCookie(policy: policy)
        await withCheckedContinuation { continuation in
            store.setCookie(cookie) { continuation.resume() }
        }
        let cookies = await store.allCookies()
        XCTAssertEqual(cookies.count, 1)
        let installed = try XCTUnwrap(cookies.first)
        XCTAssertEqual(installed.name, policy.cookieName)
        XCTAssertEqual(installed.value, login.value)
        XCTAssertEqual(installed.path, "/test-prefix")
        XCTAssertEqual(installed.domain, policy.base.host)
        XCTAssertTrue(installed.isHTTPOnly && installed.isSecure)
        let separate = await shell.httpCookieStore.allCookies()
        XCTAssertTrue(separate.isEmpty)
        await withCheckedContinuation { continuation in
            store.delete(installed) { continuation.resume() }
        }
        let afterLogout = await store.allCookies()
        XCTAssertTrue(afterLogout.isEmpty)
    }
}
#endif
