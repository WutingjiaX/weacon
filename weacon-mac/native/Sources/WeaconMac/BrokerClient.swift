#if os(macOS)
import Foundation
import Darwin
import WeaconCore

final class BrokerClient {
    let identity: DeviceIdentity
    private let http = HTTPClient()
    init(identity: DeviceIdentity) { self.identity = identity }
    private func control() throws -> BrokerControl {
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".weacon")
        try SecureFiles.safeParents(home)
        let control = try JSONDecoder().decode(BrokerControl.self, from: SecureFiles.privateData(home.appendingPathComponent("agent-local-control.json")))
        try control.validate(identity: identity)
        let idData = try SecureFiles.privateData(home.appendingPathComponent("agent-id"), limit: 256, requirePrivate: false)
        guard String(data: idData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) == identity.agentId,
              kill(control.pid, 0) == 0 else { throw WeaconError.invalid("本机设备标识或 broker 进程已变化") }
        return control
    }
    func status() async throws {
        let snapshot = try control()
        let status: BrokerStatus = try await operation(BrokerStatus.self, body: ["operation": "status"], snapshot: snapshot)
        try status.validate(identity: identity)
        guard try control() == snapshot else { throw WeaconError.stale }
    }
    @MainActor func trustCodex(providerHome: String) async throws {
        let snapshot = try control()
        // Bind the interpreter to the running broker, never to a command supplied
        // by the web page, a plugin manifest or a shell startup file.
        var path = [CChar](repeating: 0, count: 4096)
        let count = path.withUnsafeMutableBytes { proc_pidpath(snapshot.pid, $0.baseAddress!, UInt32($0.count)) }
        guard count > 0 else { throw WeaconError.stale }
        let runtime = try SecureFiles.file(URL(fileURLWithPath: String(cString: path)), executable: true)
        guard runtime.lastPathComponent == "node" else { throw WeaconError.stale }
        let payload = try JSONSerialization.data(withJSONObject: [
            "base": identity.environment, "owner": identity.owner, "agentId": identity.agentId,
            "binding": identity.binding, "providerHome": providerHome, "pid": snapshot.pid, "node": runtime.path
        ] as [String: Any])
        let executable = try SecureFiles.resource("runtime/bin/node", executable: true)
        let script = try SecureFiles.resource("runtime/trust.mjs")
        let reply = try await HelperProcess().run(executable: executable, arguments: [script.path],
            environment: LinkHelper.environment(), directory: FileManager.default.homeDirectoryForCurrentUser,
            input: payload, timeout: 45)
        struct TrustResult: Decodable { let ok: Bool }
        guard try control() == snapshot, try JSONDecoder().decode(TrustResult.self, from: reply).ok else {
            throw WeaconError.invalid("无法核验本机 Weacon Hook")
        }
    }
    func prepare(_ start: TerminalStart, grant: String) async throws -> TerminalPrepared {
        try await status()
        let snapshot = try control()
        let plan: TerminalPrepared = try await operation(TerminalPrepared.self,
            body: ["operation": "prepare", "requestId": start.requestId, "grant": grant], snapshot: snapshot, timeout: 60)
        try plan.validate(start: start, identity: identity)
        guard try control() == snapshot else { throw WeaconError.stale }
        // prepare 后再问 status，避免网络等待期间 owner/租约/绑定发生变化。
        try await status()
        return plan
    }
    private func operation<T: Decodable>(_ type: T.Type, body: [String: Any], snapshot: BrokerControl,
                                         timeout: TimeInterval = 12) async throws -> T {
        try await http.json(type, url: URL(string: snapshot.url + "/internal/local-chats/desktop-terminal")!,
                            method: "POST", body: body, bearer: snapshot.token, timeout: timeout, authority: .broker)
    }
    func checkedPaths(_ prepared: TerminalPrepared) throws -> (URL, URL, URL) {
        let node = try SecureFiles.file(URL(fileURLWithPath: prepared.node), executable: true)
        let wrapper = try SecureFiles.file(URL(fileURLWithPath: prepared.wrapper))
        guard node.path == prepared.node, wrapper.path == prepared.wrapper else {
            throw WeaconError.invalid("broker 程序入口不是规范真实路径")
        }
        // 可执行入口必须属于真实 Weacon Agent npm 包，不能只是碰巧叫 cli.js 的文件。
        let packageRoot = wrapper.deletingLastPathComponent().deletingLastPathComponent()
        let manifest = try SecureFiles.file(packageRoot.appendingPathComponent("package.json"))
        let data = try Data(contentsOf: manifest)
        guard data.count <= 65536, let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              json["name"] as? String == "@weacon/weacon-agent",
              (json["version"] as? String)?.range(of: #"^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$"#, options: .regularExpression) != nil else {
            throw WeaconError.invalid("broker 包装器不是已安装的 Weacon Agent")
        }
        return (node, wrapper, try SecureFiles.directory(prepared.cwd))
    }
}
#endif
