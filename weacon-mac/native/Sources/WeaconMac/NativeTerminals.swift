#if os(macOS)
import AppKit
import SwiftTerm
import WeaconCore

/// 禁止终端 OSC 自动打开任意 URL；CLI 权限提问只由用户在 PTY 中交互。
final class WeaconTerminalView: LocalProcessTerminalView {
    override func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {}
}

@MainActor final class NativeTerminals: NSObject, LocalProcessTerminalViewDelegate {
    @MainActor private final class Session {
        let start: TerminalStart
        var view: WeaconTerminalView?
        let order: UInt64
        var focusPending = true
        var phase = "authorized"
        var chatId: String?
        var error: String?
        var launching = true
        var closing = false
        var poll: Task<Void, Never>?
        init(start: TerminalStart, order: UInt64) {
            self.start = start; self.order = order
            let view = WeaconTerminalView(frame: NSRect(x: 0, y: 0, width: 800, height: 450))
            self.view = view
            view.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
            view.nativeBackgroundColor = NSColor(srgbRed: 40/255, green: 44/255, blue: 52/255, alpha: 1)
            view.nativeForegroundColor = NSColor(calibratedWhite: 0.9, alpha: 1)
            view.isHidden = true
        }
        var running: Bool { !closing && view?.process.running == true }
        func releaseView() {
            guard view?.process.running != true else { return }
            view?.isHidden = true; view?.removeFromSuperview(); view?.processDelegate = nil
            view = nil
        }
        var result: [String: Any] {
            var result: [String: Any] = ["requestId": start.requestId, "taskId": start.taskId,
                                        "provider": start.provider, "running": running, "phase": phase]
            if let chatId { result["chatId"] = chatId }
            if let error { result["error"] = error }
            return result
        }
        func matches(task: String, key: String) -> Bool {
            start.taskId == task && (start.key == key || chatId == key)
        }
    }
    private let policy: PlatformPolicy
    private let http = HTTPClient()
    private let host: NSView
    private var sessions = [String: Session]()
    private var starts = [String: Task<[String: Any], Error>]()
    private var generation = Generation()
    private var layout: TerminalLayout?
    private var identity: DeviceIdentity?
    private var credential: SessionCredential?
    private var brokerReady = false
    private var sequence: UInt64 = 0
    private var ordered: [Session] {
        sessions.values.sorted { TerminalLifecyclePolicy.precedes(active: $0.running, order: $0.order, otherActive: $1.running, otherOrder: $1.order) }
    }
    var changed: (() -> Void)?
    var expired: (() -> Void)?
    var mayDisplay: (() -> Bool)?
    var selectionMatches: ((String, String) -> Bool)?
    init(policy: PlatformPolicy, host: NSView) { self.policy = policy; self.host = host }
    private var pluginCheck: Task<Void, Never>?
    private var pluginState = StartupPlugins.State.checking
    func cancelPluginCheck() {
        pluginCheck?.cancel()
        pluginCheck = nil
    }
    func configure(identity: DeviceIdentity, credential: SessionCredential, plugins: StartupPlugins) {
        cancelPluginCheck()
        self.identity = identity; self.credential = credential; brokerReady = true
        checkPlugins(plugins)
    }
    func checkPlugins(_ plugins: StartupPlugins) {
        guard pluginCheck == nil, let identity else { return }
        pluginState = .checking
        pluginCheck = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let broker = BrokerClient(identity: identity)
                let result = try await plugins.run(verify: {
                    try await broker.status()
                }, trustCodex: { home in
                    try await broker.trustCodex(providerHome: home)
                }, progress: { state in
                    guard !Task.isCancelled else { return }
                    self.pluginState = state
                    self.changed?()
                })
                guard !Task.isCancelled else { return }
                self.pluginState = result
            } catch {
                guard !Task.isCancelled else { return }
                if error as? WeaconError == .login { self.expired?(); return }
                self.pluginState = .unavailable
            }
            self.pluginCheck = nil
            self.changed?()
        }
    }
    func probe() async throws -> [String: Any] {
        guard let identity else { return ["sessions": []] }
        let epoch = generation.value
        do {
            try await BrokerClient(identity: identity).status()
            try generation.require(epoch)
            brokerReady = true
            display()
            return ["agentId": identity.agentId, "sessions": ordered.map(\.result), "pluginState": pluginState.rawValue]
        } catch {
            try generation.require(epoch)
            brokerReady = false
            for session in sessions.values { session.view?.isHidden = true }
            return ["sessions": ordered.map(\.result), "error": "本机终端权限或连接尚未就绪，请检查 Plugin 与设备连接"]
        }
    }
    func handle(_ body: [String: Any]) async throws -> Any {
        guard let op = body["op"] as? String else { throw WeaconError.invalid("缺少终端操作") }
        switch op {
        case "probe":
            try DesktopMessage.validate(body, keys: ["v", "op"])
            return try await probe()
        case "hide":
            try DesktopMessage.validate(body, keys: ["v", "op"])
            hide(); return ["ok": true]
        case "layout":
            layout = try TerminalLayout(body)
            display(); return ["ok": true]
        case "stop":
            try DesktopMessage.validate(body, keys: ["v", "op", "taskId", "key"])
            let (task, key) = try DesktopMessage.target(body)
            guard let session = ordered.first(where: { $0.matches(task: task, key: key) }) else {
                throw WeaconError.invalid("找不到本 App 的终端")
            }
            stop(session); return ["ok": true]
        case "start":
            let input = try TerminalStart(body)
            let epoch = generation.value
            await pluginCheck?.value
            try generation.require(epoch)
            guard selectionMatches?(input.taskId, input.key) == true else { throw WeaconError.stale }
            return try await start(input)
        default: throw WeaconError.invalid("未知的终端操作")
        }
    }
    private func start(_ input: TerminalStart) async throws -> [String: Any] {
        guard let identity, let credential else { throw WeaconError.login }
        if let existing = sessions[input.requestId] {
            guard existing.start == input else { throw WeaconError.invalid("请求 ID 已用于不同终端") }
            if let pending = starts[input.requestId] { return try await pending.value }
            return existing.result
        }
        guard sessions.values.filter({ $0.running || $0.launching }).count < 32,
              layout?.taskId == input.taskId, layout?.key == input.key else {
            throw WeaconError.invalid("请先选择当前 Task 的可见终端，或关闭多余终端")
        }
        if let existing = sessions.values.first(where: { $0.running && input.chatId != nil && $0.chatId == input.chatId }) {
            guard existing.start.taskId == input.taskId, existing.start.provider == input.provider else {
                throw WeaconError.invalid("原生会话与终端 Provider 不匹配")
            }
            display(); return existing.result
        }
        if sessions.count >= 128 {
            for old in ordered.reversed() where !old.running && !old.launching && old.view?.process.running != true {
                old.poll?.cancel(); old.releaseView(); sessions[old.start.requestId] = nil
                if sessions.count < 128 { break }
            }
        }
        let epoch = generation.value
        sequence &+= 1
        let session = Session(start: input, order: sequence)
        session.view?.processDelegate = self
        sessions[input.requestId] = session
        let operation = Task { @MainActor [weak self] () throws -> [String: Any] in
            guard let self else { throw WeaconError.stale }
            defer {
                session.launching = false
                if self.sessions[input.requestId] === session { self.starts[input.requestId] = nil; self.changed?() }
                session.releaseView()
            }
            do {
                let receipt: LaunchReceipt = try await self.http.json(LaunchReceipt.self,
                    url: self.policy.endpoint("/api/tasks/\(input.taskId)/native-chat-launches"),
                    method: "POST", body: input.payload, cookie: credential.header(policy: self.policy))
                try self.generation.require(epoch)
                try receipt.validate(start: input, identity: identity, initial: true)
                session.phase = receipt.phase; session.chatId = receipt.chatId
                guard receipt.phase == "authorized", let grant = receipt.grant else {
                    session.error = "此终端已启动过。请查看历史，或重新选择继续对话。"
                    self.poll(session, identity: identity, credential: credential, epoch: epoch)
                    return session.result
                }
                try Task.checkCancellation()
                guard !session.closing else { throw WeaconError.stale }
                let broker = BrokerClient(identity: identity)
                let plan = try await broker.prepare(input, grant: grant)
                try self.generation.require(epoch)
                try Task.checkCancellation()
                guard !session.closing, self.layout?.taskId == input.taskId, self.layout?.key == input.key,
                      self.selectionMatches?(input.taskId, input.key) == true,
                      let view = session.view else { throw WeaconError.stale }
                let (node, wrapper, cwd) = try broker.checkedPaths(plan)
                var environment = LinkHelper.environment()
                for key in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID", "GIT_DIR", "GIT_WORK_TREE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] {
                    environment[key] = nil
                }
                environment["TERM"] = "xterm-256color"
                environment["WEACON_DESKTOP_TICKET"] = plan.ticket
                self.host.addSubview(view)
                // 不经过 shell，不执行网页命令，不传任何跳过批准/信任的 CLI 参数。
                view.startProcess(executable: node.path,
                    args: [wrapper.path, "local-chats", "desktop-enter", input.requestId],
                    environment: environment.map { "\($0.key)=\($0.value)" }, currentDirectory: cwd.path)
                guard view.process.running else { throw WeaconError.invalid("原生 PTY 未能启动") }
                session.phase = "waiting"
                self.brokerReady = true
                self.display()
                self.poll(session, identity: identity, credential: credential, epoch: epoch)
                return session.result
            } catch {
                if (try? self.generation.require(epoch)) != nil {
                    if let failure = error as? WeaconError, case .broker(let issue) = failure {
                        session.error = issue.message
                    } else {
                        session.error = error is CancellationError || error as? WeaconError == .stale ? "终端启动已取消" : "终端启动失败，请检查设备、Plugin 与原生 CLI"
                    }
                    session.phase = "closed"
                    if error as? WeaconError == .login { self.expired?() }
                }
                throw error
            }
        }
        starts[input.requestId] = operation
        changed?()
        return try await operation.value
    }
    private func poll(_ session: Session, identity: DeviceIdentity, credential: SessionCredential, epoch: UInt64) {
        session.poll?.cancel()
        session.poll = Task { @MainActor [weak self, weak session] in
            guard let self, let session else { return }
            while !Task.isCancelled {
                do {
                    let receipt: LaunchReceipt = try await self.http.json(LaunchReceipt.self,
                        url: self.policy.endpoint("/api/tasks/\(session.start.taskId)/native-chat-launches/\(session.start.requestId)"),
                        cookie: credential.header(policy: self.policy))
                    try self.generation.require(epoch)
                    try Task.checkCancellation()
                    try receipt.validate(start: session.start, identity: identity, initial: false)
                    if session.phase == "registered" && receipt.phase != "registered" { throw WeaconError.invalid("平台回执状态回退") }
                    let changed = session.phase != receipt.phase || session.chatId != receipt.chatId || session.error != receipt.error
                    session.phase = receipt.phase; session.chatId = receipt.chatId; session.error = receipt.error
                    if changed { self.changed?(); self.display() }
                    if receipt.phase == "registered" || receipt.phase == "closed" { return }
                } catch {
                    guard !Task.isCancelled, (try? self.generation.require(epoch)) != nil else { return }
                    if error as? WeaconError == .login { self.expired?(); return }
                    session.error = "同步暂时中断，稍后会自动重试。"
                    self.changed?()
                }
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }
    func suspend() { for session in sessions.values { session.view?.isHidden = true } }
    func hide() { layout = nil; suspend() }
    func invalidateGeometry() { suspend() }
    func routeChanged() {
        guard let layout, selectionMatches?(layout.taskId, layout.key) == true else { hide(); return }
        display()
    }
    func display() {
        guard brokerReady, mayDisplay?() == true, let layout,
              selectionMatches?(layout.taskId, layout.key) == true,
              let rect = layout.nativeRect(viewSize: host.bounds.size),
              let session = ordered.first(where: { $0.running && $0.matches(task: layout.taskId, key: layout.key) }),
              let view = session.view else { suspend(); return }
        // 周期 probe 不隐藏当前 first responder，避免中断输入法组合输入。
        for other in sessions.values where other !== session { other.view?.isHidden = true }
        view.frame = rect
        view.isHidden = false
        if session.focusPending, let window = view.window, window.isKeyWindow {
            session.focusPending = false
            _ = window.makeFirstResponder(view)
        }
    }
    private func stop(_ session: Session) {
        session.closing = true
        starts[session.start.requestId]?.cancel()
        session.view?.isHidden = true
        guard let view = session.view else { changed?(); return }
        let process = view.process!
        let pid = process.shellPid
        view.removeFromSuperview()
        guard process.running, pid > 1 else { session.releaseView(); changed?(); return }
        // forkpty 子进程拥有独立 session；只在确认为其组长时发送组信号。
        let group = getpgid(pid) == pid
        kill(group ? -pid : pid, SIGTERM)
        Task { @MainActor [weak self, session] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if process.running, process.shellPid == pid {
                kill(group && getpgid(pid) == pid ? -pid : pid, SIGKILL)
                view.terminate()
            }
            session.releaseView()
            self?.changed?()
        }
        changed?()
    }
    func reset() {
        cancelPluginCheck()
        generation.advance()
        identity = nil; credential = nil; brokerReady = false; hide()
        for task in starts.values { task.cancel() }
        starts.removeAll()
        for session in sessions.values { stop(session); session.poll?.cancel() }
        sessions.removeAll()
        changed?()
    }
    func shutdown() async {
        let owned = Array(sessions.values)
        reset()
        try? await Task.sleep(nanoseconds: 1_700_000_000)
        // 退出前强制结束仍运行的自有 PTY；不操作 broker、supervisor 或其他终端。
        for session in owned {
            if let view = session.view, view.process.running {
                let pid = view.process.shellPid
                if pid > 1 { kill(getpgid(pid) == pid ? -pid : pid, SIGKILL) }
                view.terminate()
            }
            session.releaseView()
        }
    }
    nonisolated func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}
    nonisolated func setTerminalTitle(source: LocalProcessTerminalView, title: String) {}
    nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    nonisolated func processTerminated(source: TerminalView, exitCode: Int32?) {
        Task { @MainActor [weak self] in
            guard let self, let session = self.sessions.values.first(where: { $0.view === source }) else { return }
            session.view?.isHidden = true
            if let exitCode, exitCode != 0 { session.error = "原生终端已退出（状态 \(exitCode)）" }
            session.view?.removeFromSuperview()
            // SwiftTerm 的 delegate 先于 childStopped；下一个主线程 turn 再释放 view。
            Task { @MainActor in
                await Task.yield()
                session.releaseView()
            }
            self.changed?()
        }
    }
}
#endif
