#if os(macOS)
import AppKit
import WebKit
import WeaconCore

final class TerminalHost: NSView {
    var geometryChanged: (() -> Void)?
    override func setFrameSize(_ newSize: NSSize) {
        let changed = frame.size != newSize
        super.setFrameSize(newSize)
        if changed { geometryChanged?() }
    }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self ? nil : hit
    }
}

@MainActor final class WeaconWindow: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply, WKHTTPCookieStoreObserver, NSWindowDelegate {
    let window: NSWindow
    private let policy: PlatformPolicy
    private let shell: WKWebView
    private let platform: WKWebView
    private let terminalHost = TerminalHost()
    private let controller: SessionController
    private let terminals: NativeTerminals
    private let shellURL: URL
    private var workspace = false
    private var portal: PortalClient?
    private var webMode = false
    private var portalSelection: TerminalLayout?
    private var pageReady = false
    private var observers = [NSKeyValueObservation]()
    private var visibilityObservers = [NSObjectProtocol]()
    private var storageCleanup: Task<Void, Never>?
    init(policy: PlatformPolicy) throws {
        self.policy = policy
        shellURL = try SecureFiles.resource("shell/index.html")
        controller = SessionController(policy: policy)
        let shellConfig = WKWebViewConfiguration()
        shellConfig.websiteDataStore = .nonPersistent()
        shell = WKWebView(frame: .zero, configuration: shellConfig)
        let platformConfig = WKWebViewConfiguration()
        platformConfig.websiteDataStore = .nonPersistent()
        platform = WKWebView(frame: .zero, configuration: platformConfig)
        platform.allowsBackForwardNavigationGestures = true
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 840),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        terminals = NativeTerminals(policy: policy, host: terminalHost)
        super.init()
        window.title = "Weacon"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.appearance = NSAppearance(named: .darkAqua)
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 900, height: 600)
        window.center()
        window.delegate = self
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 1280, height: 840))
        window.contentView = content
        for view in [shell, platform, terminalHost] as [NSView] {
            view.frame = content.bounds
            view.autoresizingMask = [.width, .height]
            content.addSubview(view)
        }
        platform.isHidden = true
        shell.navigationDelegate = self; platform.navigationDelegate = self
        shell.uiDelegate = self; platform.uiDelegate = self
        shell.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "weaconShell")
        shell.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "weaconPortal")
        platform.configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "weaconDesktop")
        platform.configuration.websiteDataStore.httpCookieStore.add(self)
        terminals.changed = { [weak self] in
            guard let self, self.workspace else { return }
            let target = self.webMode ? self.platform : self.shell
            target.evaluateJavaScript("window.dispatchEvent(new Event('weacon-desktop-changed'))", completionHandler: nil)
        }
        terminals.expired = { [weak self] in self?.controller.expire() }
        terminals.mayDisplay = { [weak self] in
            guard let self, self.workspace, self.window.isVisible, !self.window.isMiniaturized,
                  self.window.occlusionState.contains(.visible) else { return false }
            if !self.webMode { return self.portalSelection?.rect != nil }
            guard self.pageReady, !self.platform.isHidden, let url = self.platform.url else { return false }
            return self.policy.allowsTerminalFrame(url, mainFrame: true)
        }
        terminals.selectionMatches = { [weak self] task, key in
            guard let self, self.workspace else { return false }
            if !self.webMode {
                return self.portalSelection?.taskId == task && self.portalSelection?.key == key
                    && self.portal?.contains(task) == true
            }
            guard let url = self.platform.url else { return false }
            return self.policy.matchesTerminalSelection(url, task: task, key: key)
        }
        terminalHost.geometryChanged = { [weak self] in self?.terminals.invalidateGeometry() }
        controller.notify = { [weak self] state in self?.notifyShell(state) }
        controller.showShell = { [weak self] in self?.showShell() }
        controller.clearWorkspace = { [weak self] in await self?.clearWorkspace() }
        controller.enterWorkspace = { [weak self] identity, credential in
            guard let self else { throw WeaconError.stale }
            await self.storageCleanup?.value
            try Task.checkCancellation()
            let cookie = try credential.webCookie(policy: policy)
            let cookieStore = self.platform.configuration.websiteDataStore.httpCookieStore
            await withCheckedContinuation { continuation in
                cookieStore.setCookie(cookie) { continuation.resume() }
            }
            try Task.checkCancellation()
            let cookies: [HTTPCookie] = await withCheckedContinuation { continuation in
                cookieStore.getAllCookies { continuation.resume(returning: $0) }
            }
            let installed = cookies.filter { $0.name == policy.cookieName }
            try Task.checkCancellation()
            guard installed.count == 1, let actual = installed.first,
                  actual.value == credential.value, actual.domain == policy.base.host,
                  actual.path == policy.cookiePath, actual.isSecure, actual.isHTTPOnly else {
                throw WeaconError.invalid("WK 存储未确认安全会话 Cookie")
            }
            let portal = PortalClient(policy: policy, identity: identity, credential: credential)
            self.terminals.configure(identity: identity, credential: credential, plugins: portal.startupPlugins())
            self.workspace = true; self.pageReady = false
            self.portal = portal
            self.setWebMode(false)
        }
        // SPA 的 URL 变动、导航和 resize 都先撤下覆盖层；迟到回执只更新会话，不选择网页。
        observers.append(platform.observe(\.url, options: [.new]) { [weak self] _, _ in
            Task { @MainActor in
                guard let self, self.webMode else { return }
                self.terminals.routeChanged()
                if self.workspace, let url = self.platform.url, self.policy.isAuthentication(url) {
                    self.controller.expire()
                }
            }
        })
        for name in [NSWindow.didMiniaturizeNotification, NSWindow.didDeminiaturizeNotification,
                     NSWindow.didChangeOcclusionStateNotification, NSWindow.willEnterFullScreenNotification,
                     NSWindow.willExitFullScreenNotification, NSWindow.didEnterFullScreenNotification,
                     NSWindow.didExitFullScreenNotification] {
            visibilityObservers.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] notification in
                Task { @MainActor in
                    guard let self else { return }
                    if notification.name == NSWindow.willEnterFullScreenNotification || notification.name == NSWindow.willExitFullScreenNotification {
                        self.terminals.suspend()
                    } else { self.terminals.display() }
                }
            })
        }
        shell.loadFileURL(shellURL, allowingReadAccessTo: shellURL.deletingLastPathComponent())
        window.makeKeyAndOrderFront(nil)
    }
    private func notifyShell(_ state: ShellStatus) {
        guard let data = try? JSONEncoder().encode(state), let json = String(data: data, encoding: .utf8) else { return }
        shell.evaluateJavaScript("window.dispatchEvent(new CustomEvent('weacon-shell',{detail:\(json)}))", completionHandler: nil)
    }
    private func setWebMode(_ enabled: Bool) {
        terminals.hide()
        portalSelection = nil
        webMode = enabled
        platform.isHidden = !enabled
        let bounds = shell.bounds
        platform.frame = NSRect(x: 0, y: 0, width: bounds.width, height: max(0, bounds.height - 36))
        terminalHost.frame = enabled ? platform.frame : bounds
        _ = window.makeFirstResponder(enabled ? platform : shell)
    }

    private func showShell() {
        workspace = false; pageReady = false
        portal = nil
        terminals.cancelPluginCheck()
        setWebMode(false)
        // 本地首页始终不包含 Cookie；退出后重新初始化 React 状态。
        if shell.url.map({ PlatformPolicy.localShellFrame($0, index: shellURL, mainFrame: true) }) != true {
            shell.loadFileURL(shellURL, allowingReadAccessTo: shellURL.deletingLastPathComponent())
        }
    }
    private func clearWorkspace() async {
        workspace = false; pageReady = false
        terminals.hide()
        platform.stopLoading()
        platform.loadHTMLString("", baseURL: nil)
        let previous = storageCleanup
        let store = platform.configuration.websiteDataStore
        let terminals = self.terminals
        let cleanup = Task { @MainActor in
            await previous?.value
            await terminals.shutdown()
            await withCheckedContinuation { continuation in
                store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {
                    continuation.resume()
                }
            }
        }
        storageCleanup = cleanup
        await cleanup.value
    }
    func callback(_ url: URL) { controller.callback(url) }
    nonisolated func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { @MainActor [weak self] in
            guard let self, self.workspace, let credential = self.controller.credential else { return }
            let cookies: [HTTPCookie] = await withCheckedContinuation { continuation in
                cookieStore.getAllCookies { continuation.resume(returning: $0) }
            }
            guard self.workspace, self.controller.credential == credential else { return }
            let session = cookies.filter { $0.name == self.policy.cookieName }
            guard session.count == 1, let cookie = session.first,
                  cookie.value == credential.value, cookie.domain == self.policy.base.host,
                  cookie.path == self.policy.cookiePath, cookie.isSecure, cookie.isHTTPOnly,
                  (cookie.expiresDate ?? .distantPast) > Date() else {
                self.controller.expire(); return
            }
        }
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let body = message.body as? [String: Any], message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url else { replyHandler(nil, "无效的消息来源"); return }
        if message.name == "weaconShell" || message.name == "weaconPortal" {
            guard message.webView === shell,
                  PlatformPolicy.localShellFrame(url, index: shellURL, mainFrame: true),
                  let currentShell = shell.url,
                  PlatformPolicy.localShellFrame(currentShell, index: shellURL, mainFrame: true) else {
                replyHandler(nil, "启动桥只允许包内首页"); return
            }
            if message.name == "weaconPortal" {
                guard workspace, let portal else { replyHandler(nil, "请先连接本机"); return }
                Task { @MainActor in
                    do {
                        guard self.portal === portal else { throw WeaconError.stale }
                        let result = try await portalRequest(body, portal: portal)
                        guard self.portal === portal else { throw WeaconError.stale }
                        replyHandler(result, nil)
                    } catch {
                        if self.portal === portal, error as? WeaconError == .login { controller.expire() }
                        replyHandler(nil, (error as? WeaconError)?.errorDescription ?? "无法访问 Weacon，请检查网络后再试。")
                    }
                }
                return
            }
            Task { @MainActor in
                do { replyHandler(try await controller.handle(body), nil) }
                catch { replyHandler(nil, "启动页操作失败，请重新检查") }
            }
        } else if message.name == "weaconDesktop" {
            let origin = message.frameInfo.securityOrigin
            guard message.webView === platform, workspace, webMode, pageReady,
                  origin.protocol == "https", origin.host.lowercased() == policy.base.host?.lowercased(),
                  (origin.port == 0 ? 443 : origin.port) == (policy.base.port ?? 443),
                  policy.allowsTerminalFrame(url, mainFrame: true), let current = platform.url,
                  policy.allowsTerminalFrame(current, mainFrame: true) else {
                replyHandler(nil, "终端桥只允许当前平台 Task 主页面"); return
            }
            if let task = body["taskId"] as? String,
               !policy.matchesTerminalSelection(current, task: task,
                                                key: body["key"] as? String ?? body["requestId"] as? String,
                                                chat: body["chatId"] as? String) {
                replyHandler(nil, "终端消息不属于当前选中的 Task 或 Chat"); return
            }
            Task { @MainActor in
                guard workspace, webMode, pageReady, platform.url == current else {
                    replyHandler(nil, "页面选择已变化"); return
                }
                do { replyHandler(try await terminals.handle(body), nil) }
                catch {
                    if let failure = error as? WeaconError, case .broker(let issue) = failure {
                        replyHandler(nil, issue.message)
                    } else { replyHandler(nil, "原生终端操作失败，请检查本机连接和 Plugin") }
                }
            }
        } else { replyHandler(nil, "未知桥接口") }
    }
    private func portalRequest(_ body: [String: Any], portal: PortalClient) async throws -> Any {
        let op = body["op"] as? String
        if op == "home" {
            try DesktopMessage.validate(body, keys: ["v", "op"])
            setWebMode(false)
            return ["ok":true]
        }
        guard !webMode else { throw WeaconError.stale }
        switch op {
        case "checkPlugins":
            try DesktopMessage.validate(body, keys: ["v", "op"])
            terminals.checkPlugins(portal.startupPlugins())
            return ["ok":true]
        case "web":
            let url = try portal.webURL(body)
            pageReady = false
            setWebMode(true)
            platform.load(URLRequest(url: url))
            return ["ok":true]
        case "layout":
            let next = try TerminalLayout(body)
            guard portal.contains(next.taskId), next.rect.map({ $0.minY >= 35 }) ?? true else {
                throw WeaconError.invalid("请重新选择本机任务。")
            }
            portalSelection = next
            return try await terminals.handle(body)
        case "hide":
            portalSelection = nil
            return try await terminals.handle(body)
        case "start":
            let target = try TerminalStart(body)
            guard portal.contains(target.taskId), portalSelection?.taskId == target.taskId,
                  portalSelection?.key == target.key, portalSelection?.rect != nil else { throw WeaconError.stale }
            return try await terminals.handle(body)
        case "stop", "probe": return try await terminals.handle(body)
        default:
            let result = try await portal.handle(body)
            if self.portal === portal && !webMode { terminals.routeChanged() }
            return result
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if webView === shell {
            decisionHandler(PlatformPolicy.localShellFrame(url, index: shellURL, mainFrame: true) ? .allow : .cancel)
            return
        }
        if !webMode && workspace { decisionHandler(.cancel); return }
        if navigationAction.targetFrame?.isMainFrame == true { terminals.hide() }
        if url.absoluteString == "about:blank" && !workspace { decisionHandler(.allow); return }
        if policy.isAuthentication(url) {
            decisionHandler(.cancel)
            controller.expire()
            return
        }
        if workspace && policy.contains(url) && navigationAction.targetFrame != nil {
            decisionHandler(.allow); return
        }
        decisionHandler(.cancel)
        if navigationAction.navigationType == .linkActivated, navigationAction.targetFrame?.isMainFrame != false,
           url.scheme == "https", url.user == nil, url.password == nil {
            _ = NSWorkspace.shared.open(url)
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if webView === platform {
            guard let url = navigationResponse.response.url, policy.contains(url), !policy.isAuthentication(url), workspace else {
                decisionHandler(.cancel); return
            }
            if let http = navigationResponse.response as? HTTPURLResponse {
                if http.statusCode == 401 { decisionHandler(.cancel); controller.expire(); return }
                if http.statusCode >= 400 { decisionHandler(.cancel); workspaceFailed(); return }
            }
        }
        decisionHandler(.allow)
    }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if webView === platform && webMode { pageReady = false; terminals.hide() }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === shell { notifyShell(controller.status); return }
        guard workspace, webMode, let url = platform.url, policy.contains(url), !policy.isAuthentication(url) else { return }
        pageReady = true
        platform.evaluateJavaScript("window.dispatchEvent(new Event('weacon-desktop-changed'));window.dispatchEvent(new Event('resize'))", completionHandler: nil)
    }
    private func workspaceFailed(_ error: Error? = nil) {
        if let error, (error as NSError).code == NSURLErrorCancelled { return }
        guard workspace, webMode else { return }
        terminals.hide(); pageReady = false
        controller.workspaceFailed()
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if webView === platform { workspaceFailed(error) }
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === platform { workspaceFailed(error) }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === platform { workspaceFailed() } else {
            if workspace { setWebMode(false) }
            webView.reload()
        }
    }
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, url.scheme == "https", url.user == nil, url.password == nil {
            if policy.isAuthentication(url) { controller.expire() } else { _ = NSWorkspace.shared.open(url) }
        }
        return nil
    }
    func windowWillClose(_ notification: Notification) { NSApplication.shared.terminate(nil) }
    func windowDidResize(_ notification: Notification) { terminals.invalidateGeometry() }
    func logout() { controller.expire() }
    func shutdown() async {
        controller.shutdown()
        await storageCleanup?.value
        shell.configuration.userContentController.removeScriptMessageHandler(forName: "weaconShell", contentWorld: .page)
        shell.configuration.userContentController.removeScriptMessageHandler(forName: "weaconPortal", contentWorld: .page)
        platform.configuration.userContentController.removeScriptMessageHandler(forName: "weaconDesktop", contentWorld: .page)
        platform.configuration.websiteDataStore.httpCookieStore.remove(self)
        await terminals.shutdown()
        for observer in visibilityObservers { NotificationCenter.default.removeObserver(observer) }
        visibilityObservers.removeAll(); observers.removeAll()
    }
}
#endif
