import AppKit
import WebKit
import WeaconCore
import SwiftTerm

// Local fixtures only. No platform login, device broker or user shell.
@MainActor private final class Boot: NSObject, WKScriptMessageHandlerWithReply {
    let index: URL
    var received = false
    var launch: TerminalStart?
    var layout: TerminalLayout?
    init(index: URL) { self.index = index }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let url = message.frameInfo.request.url,
              PlatformPolicy.localShellFrame(url, index: index, mainFrame: message.frameInfo.isMainFrame),
              let body = message.body as? [String: Any], let op = body["op"] as? String else {
            replyHandler(nil, "Unexpected fixture request")
            return
        }
        switch (message.name, op) {
        case ("weaconShell", "boot"):
            received = true
            replyHandler(["state": "login"], nil)
        case ("weaconPortal", "tasks"):
            let task: [String: Any] = ["id":"fixture", "name":"Local Task", "state":"ready",
                "repos":["fixture-repo"], "branch":"trunk", "pinned":false, "local":false, "updated":""]
            replyHandler(["items":[task]], nil)
        case ("weaconPortal", "folders"), ("weaconPortal", "chats"):
            replyHandler(["items":[String]()], nil)
        case ("weaconPortal", "probe"):
            replyHandler(["agentId":"test-mac","sessions":[String]()] as [String: Any], nil)
        case ("weaconPortal", "layout"):
            layout = try? TerminalLayout(body)
            replyHandler(["ok":true], nil)
        case ("weaconPortal", "start"):
            launch = try? TerminalStart(body)
            replyHandler(["requestId":launch?.requestId ?? ""], nil)
        default:
            replyHandler(nil, "Unexpected fixture request")
        }
    }
}

@main @MainActor struct Smoke {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        DispatchQueue.global().asyncAfter(deadline: .now() + 25) {
            fputs("macOS smoke timed out\n", stderr)
            exit(1)
        }
        Task { @MainActor in
            do {
                try await run()
                exit(0)
            } catch {
                fputs("macOS smoke failed: \(error)\n", stderr)
                exit(1)
            }
        }
        app.run()
    }

    static func wait(_ name: String, until ready: () async throws -> Bool) async throws {
        for _ in 0..<160 {
            if try await ready() { return }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw WeaconError.invalid(name)
    }

    static func checkStartup(policy: PlatformPolicy, credential: SessionCredential) async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: home) }
        let store = SessionFile(policy: policy, home: home)
        try store.save(credential)
        let restored = try SessionFile(policy: policy, home: home).load()
        let other = try PlatformPolicy(base: "https://platform.example.test/other-prefix")
        guard restored?.value == credential.value, try SessionFile(policy: other, home: home).load() == nil else {
            throw WeaconError.invalid("Session restore and scope")
        }
        let directory = home.appendingPathComponent(".weacon/mac-sessions")
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        func mode(_ url: URL) throws -> Int? {
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            return (attrs[.posixPermissions] as? NSNumber)?.intValue
        }
        guard files.count == 1, try mode(directory) == 0o700, try mode(files[0]) == 0o600 else {
            throw WeaconError.invalid("Unsafe session permissions")
        }
        try store.clear()
        guard try store.load() == nil else { throw WeaconError.invalid("Session logout") }
        print("PASS private session file permissions / restore / isolation / logout")

        let identity = try DeviceIdentity(owner: "fixture", agentId: "mac", binding: String(repeating:"a", count:64),
                                          environment: policy.base.absoluteString)
        var installed = false
        var trusted = false
        var verified = false
        let portal = PortalClient(policy: policy, identity: identity) { url, body in
            guard url.path == "/test-prefix/api/agents/mac/action", let name = body?["type"] as? String else {
                throw WeaconError.invalid("Unexpected plugin target")
            }
            let result: [String:Any]
            switch name {
            case "plugin-status":
                result = ["results": [["provider":"codex","providerHome":home.path, "status":trusted ? "ready" : installed ? "needs-trust" : "installed"]]]
            case "aiagent-capabilities":
                result = ["pluginManagement":1, "providers":["codex":["available":true]]]
            case "plugin-install":
                guard verified, !installed, (body?["payload"] as? [String:[String]])?["providers"] == ["codex"] else {
                    throw WeaconError.invalid("Unexpected plugin installation")
                }
                installed = true
                result = ["accepted":true]
            default: throw WeaconError.invalid("Unexpected plugin operation")
            }
            return ["ok":true, "agentId":"mac", "body":["ok":true, "type":name, "result":result] as [String:Any]]
        }
        let outcome = try await portal.startupPlugins().run(verify: { verified = true }, trustCodex: { path in
            guard installed, verified, home.path == path else { throw WeaconError.stale }
            trusted = true
        }, progress: { _ in })
        guard installed, trusted, outcome == .ready else { throw WeaconError.invalid("Plugin recheck") }
        print("PASS startup plugin repair / binding check / scoped trust / verification with isolated responses")
    }

    static func run() async throws {
        let policy = try PlatformPolicy(base: "https://platform.example.test/test-prefix")
        let credential = try SessionCredential.exchangeCookie(
            "weacon_session=test.app.session; Path=/test-prefix; HttpOnly; Secure; Max-Age=600; SameSite=Lax",
            policy: policy)
        try await checkStartup(policy: policy, credential: credential)
        let workspace = WKWebsiteDataStore.nonPersistent()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let store = workspace.httpCookieStore
        let cookie = try credential.webCookie(policy: policy)
        await withCheckedContinuation { continuation in
            store.setCookie(cookie) { continuation.resume() }
        }
        let cookies = await store.allCookies()
        guard cookies.count == 1, let saved = cookies.first, saved.value == credential.value,
              saved.name == policy.cookieName, saved.domain == policy.base.host, saved.path == policy.cookiePath,
              saved.isHTTPOnly, saved.isSecure, await config.websiteDataStore.httpCookieStore.allCookies().isEmpty
        else { throw WeaconError.invalid("WK cookie round trip or isolation") }
        await withCheckedContinuation { continuation in
            store.delete(saved) { continuation.resume() }
        }
        guard await store.allCookies().isEmpty else { throw WeaconError.invalid("WK cookie cleanup") }
        print("PASS WebKit ephemeral cookie write/read/isolation/delete")

        let index = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
        let boot = Boot(index: index)
        config.userContentController.addScriptMessageHandler(boot, contentWorld: .page, name: "weaconShell")
        config.userContentController.addScriptMessageHandler(boot, contentWorld: .page, name: "weaconPortal")
        let frame = NSRect(x: 0, y: 0, width: 960, height: 640)
        let window = NSWindow(contentRect: frame, styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.title = "Weacon Mac • Smoke"
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let web = WKWebView(frame: frame, configuration: config)
        window.contentView = web
        window.orderBack(nil)
        web.loadFileURL(index, allowingReadAccessTo: index.deletingLastPathComponent())
        try await wait("AppKit window / React login") {
            guard window.isVisible, web.window === window, boot.received else { return false }
            let js = "document.querySelector('button')?.textContent.trim() === '在浏览器中登录' && document.querySelector('.wordmark img')?.naturalWidth > 0"
            return try await web.evaluateJavaScript(js) as? Bool == true
        }
        print("PASS AppKit window / WKWebView local React boot, logo and login button")
        _ = try await web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('weacon-shell',{detail:{state:'ready'}}))")
        try await wait("Portal renders the local Task") {
            let js = "document.querySelector('.p-home h1')?.textContent === 'Local Task' && document.querySelector('.p-choices .codex')?.naturalWidth > 0"
            return try await web.evaluateJavaScript(js) as? Bool == true
        }
        _ = try await web.evaluateJavaScript("document.querySelector('.p-choices .codex').closest('button').click()")
        try await wait("Portal selects a local CLI") {
            guard let launch = boot.launch, let layout = boot.layout else { return false }
            return launch.provider == "codex" && launch.taskId == "fixture" && launch.repo == "fixture-repo"
                && layout.key == launch.requestId && layout.taskId == launch.taskId && layout.rect != nil
        }
        print("PASS local Task portal / terminal geometry / Codex launch intent")

        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: home) }
        let term = LocalProcessTerminalView(frame: frame)
        window.contentView = term
        let width = term.getWindowSize().ws_col
        window.setContentSize(NSSize(width: 700, height: 500))
        guard term.window === window, term.getWindowSize().ws_col < width else {
            throw WeaconError.invalid("terminal resize")
        }
        let script = "[ -t 0 ] && [ -t 1 ] && echo PTY_READY && read -r input && [ \"$input\" = ping ] && echo PTY_OK"
        term.startProcess(executable: "/bin/sh", args: ["-c", script],
                          environment: ["HOME=\(home.path)", "PATH=/usr/bin:/bin", "TERM=xterm-256color"],
                          currentDirectory: home.path)
        defer { if term.process.running { term.terminate() } }
        func output() -> String { String(decoding: term.getTerminal().getBufferAsData(), as: UTF8.self) }
        try await wait("PTY ready") { output().contains("PTY_READY") }
        term.send(txt: "ping\r")
        try await wait("PTY input/output/exit") { output().contains("PTY_OK") && !term.process.running }
        print("PASS SwiftTerm AppKit resize, local PTY stdin/stdout and exit")
    }
}
