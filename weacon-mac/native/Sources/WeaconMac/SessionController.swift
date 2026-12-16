#if os(macOS)
import AppKit
import WebKit
import WeaconCore

@MainActor final class SessionController {
    let policy: PlatformPolicy
    let helper = LinkHelper()
    private let http = HTTPClient()
    private let sessionFile: SessionFile
    private var generation = Generation()
    private var attempt: LoginAttempt?
    private var loginTimeout: Task<Void, Never>?
    private var operation: Task<Void, Never>?
    private var renewal: Task<Void, Never>?
    private(set) var status = ShellStatus(.checking)
    private(set) var credential: SessionCredential?
    private var owner: String?
    var notify: ((ShellStatus) -> Void)?
    var showShell: (() -> Void)?
    var enterWorkspace: ((DeviceIdentity, SessionCredential) async throws -> Void)?
    var clearWorkspace: (() async -> Void)?
    init(policy: PlatformPolicy) { self.policy = policy; sessionFile = SessionFile(policy: policy) }
    func setStatus(_ value: ShellStatus) { status = value; notify?(value) }
    func handle(_ body: [String: Any]) async throws -> [String: Any] {
        guard Set(body.keys) == Set(["op"]), let op = body["op"] as? String else {
            throw WeaconError.invalid("启动页只接受单一 op")
        }
        switch op {
        case "boot":
            if status.state == .checking && operation == nil { check() }
        case "retry":
            if operation == nil && status.state != .waiting && status.state != .ready { check() }
        case "login": try login()
        case "cancel":
            invalidate()
            showShell?()
            setStatus(ShellStatus(credential == nil ? .login : .error, "已取消登录。"))
        default: throw WeaconError.invalid("未知的启动页操作")
        }
        return result()
    }
    private func result() -> [String: Any] {
        var result: [String: Any] = ["state": status.state.rawValue]
        if let message = status.message { result["message"] = message }
        return result
    }
    private func invalidate() {
        generation.advance()
        attempt?.cancel(); attempt = nil
        loginTimeout?.cancel(); loginTimeout = nil
        operation?.cancel(); operation = nil
        renewal?.cancel(); renewal = nil
        helper.cancel()
    }
    private func login() throws {
        guard status.state != .ready else { throw WeaconError.invalid("请先退出当前账号") }
        invalidate()
        let value = try NativePKCE.attempt()
        attempt = value
        showShell?()
        if credential != nil { credential = nil; owner = nil }
        setStatus(ShellStatus(.waiting, "请在系统默认浏览器完成登录"))
        guard NSWorkspace.shared.open(value.startURL(policy: policy)) else {
            attempt?.cancel(); attempt = nil
            setStatus(ShellStatus(.error, "无法打开默认浏览器")); return
        }
        let epoch = generation.value
        loginTimeout = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000_000)
            guard !Task.isCancelled, let self, (try? self.generation.require(epoch)) != nil else { return }
            self.attempt?.cancel(); self.attempt = nil
            self.setStatus(ShellStatus(.login, "浏览器登录已过期，请重新登录"))
        }
    }
    func callback(_ url: URL) {
        guard var value = attempt else { return }
        let payload: [String: String]
        do { payload = try value.redeem(url); attempt = value }
        catch { return } // 错误或重复回调不能覆盖当前状态。
        loginTimeout?.cancel(); loginTimeout = nil
        let epoch = generation.value
        setStatus(ShellStatus(.checking, "正在验证登录会话"))
        operation = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let (data, response) = try await self.http.request(self.policy.endpoint("/api/auth/desktop/exchange"),
                                                                  method: "POST", body: payload)
                try self.generation.require(epoch)
                guard response.statusCode == 200,
                      (try JSONSerialization.jsonObject(with: data) as? [String: Any])?["ok"] as? Bool == true,
                      let raw = response.value(forHTTPHeaderField: "Set-Cookie") else {
                    throw WeaconError.invalid("登录兑换失败或缺少会话 Cookie")
                }
                let credential = try SessionCredential.exchangeCookie(raw, policy: self.policy)
                let owner = try await self.validate(credential)
                try self.generation.require(epoch)
                // 清除旧 owner 的 Web 存储及所属进程后才允许保存/写入新账号。
                await self.clearWorkspace?()
                try self.generation.require(epoch)
                try self.sessionFile.save(credential)
                self.credential = credential; self.owner = owner
                self.operation = nil
                self.check()
            } catch { self.failed(error, epoch: epoch) }
        }
    }
    private struct Session: Decodable {
        struct User: Decodable { let id: String }
        let ok: Bool
        let user: User
    }
    private func validate(_ credential: SessionCredential) async throws -> String {
        let result: Session = try await http.json(Session.self, url: policy.endpoint("/api/auth/desktop/session"),
                                                  cookie: credential.header(policy: policy))
        guard result.ok, !result.user.id.isEmpty, result.user.id.utf8.count <= 1024 else { throw WeaconError.login }
        return result.user.id
    }
    private func check() {
        guard operation == nil else { return }
        let epoch = generation.advance()
        setStatus(ShellStatus(.checking))
        operation = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let saved: SessionCredential?
                if let credential = self.credential { saved = credential } else { saved = try self.sessionFile.load() }
                guard let credential = saved else {
                    try self.generation.require(epoch)
                    self.operation = nil
                    self.setStatus(ShellStatus(.login))
                    return
                }
                let owner = try await self.validate(credential)
                try self.generation.require(epoch)
                if let previous = self.owner, previous != owner { throw WeaconError.login }
                self.credential = credential; self.owner = owner
                // connect reuses a live binding and only requests a grant for a new or recoverable machine.
                self.setStatus(ShellStatus(.connecting))
                let reply = try await self.helper.run(policy: self.policy, owner: owner, credential: credential)
                try self.generation.require(epoch)
                let state = try reply.checked()
                if state.state == .login {
                    self.expire(message: state.message)
                    return
                }
                if state.state == .ready {
                    let identity = try DeviceIdentity(owner: owner, agentId: reply.agentId!, binding: reply.binding!,
                                                      environment: self.policy.base.absoluteString)
                    // Node ready 已验证 owner、binding 和在线证据；终端能力不作为进入 Web 的门槛。
                    try self.generation.require(epoch)
                    try await self.enterWorkspace?(identity, credential)
                    try self.generation.require(epoch)
                    self.setStatus(ShellStatus(.ready))
                    self.watchSession(epoch: epoch)
                } else {
                    // 包内 Node 仅返回受控固定诊断；保留具体修复说明，不覆盖 React 默认引导。
                    self.setStatus(state)
                }
                self.operation = nil
            } catch { self.failed(error, epoch: epoch) }
        }
    }
    private func failed(_ error: Error, epoch: UInt64) {
        guard (try? generation.require(epoch)) != nil else { return }
        operation = nil
        if error as? WeaconError == .login {
            expire()
        } else if !(error is CancellationError) && error as? WeaconError != .stale {
            setStatus(ShellStatus(.error, "检查未完成，请确认网络、平台配置和本机 Plugin 后重试"))
        }
    }
    private func watchSession(epoch: UInt64) {
        renewal?.cancel()
        renewal = Task { @MainActor [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                guard !Task.isCancelled, (try? self.generation.require(epoch)) != nil, let credential = self.credential else { return }
                do {
                    let owner = try await self.validate(credential)
                    try self.generation.require(epoch)
                    if owner != self.owner { self.expire(message: "账号已变化，请重新登录。"); return }
                } catch {
                    guard (try? self.generation.require(epoch)) != nil else { return }
                    if error as? WeaconError == .login { self.expire(message: "登录已过期，请重新登录。"); return }
                    // 网络暂时故障不销毁凭证；禁止用失败响应认定另一账号。
                }
            }
        }
    }
    func workspaceFailed() {
        guard credential != nil else { expire(); return }
        invalidate()
        showShell?()
        setStatus(ShellStatus(.error, "工作区加载失败，请检查网络后重试。"))
    }
    func expire(message: String? = nil) {
        if credential == nil && owner == nil && (status.state == .login || status.state == .waiting || status.state == .checking && attempt != nil) {
            return
        }
        invalidate()
        credential = nil; owner = nil
        showShell?()
        do {
            try sessionFile.clear()
            setStatus(ShellStatus(.login, message))
        } catch {
            setStatus(ShellStatus(.error, "无法清除本机登录会话，请检查 ~/.weacon/mac-sessions 权限。"))
        }
        let epoch = generation.value
        operation = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.clearWorkspace?()
            guard (try? self.generation.require(epoch)) != nil else { return }
            self.operation = nil
        }
    }
    func shutdown() { invalidate() }
}
#endif
