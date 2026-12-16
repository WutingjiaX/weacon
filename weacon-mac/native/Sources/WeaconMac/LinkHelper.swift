#if os(macOS)
import Foundation
import WeaconCore

/// 不运行 shell，不读取用户自定义脚本；输入秘密不进入 argv、日志或 JS。
@MainActor final class LinkHelper {
    private let process = HelperProcess()
    func cancel() { process.cancel() }
    func run(policy: PlatformPolicy, owner: String, credential: SessionCredential) async throws -> LinkReply {
        let node = try SecureFiles.resource("runtime/bin/node", executable: true)
        let script = try SecureFiles.resource("runtime/link.mjs")
        let payload = try JSONSerialization.data(withJSONObject: ["op": "connect", "base": policy.base.absoluteString,
                                                                "owner": owner, "cookie": credential.header(policy: policy)]) + Data([10])
        let data = try await process.run(executable: node, arguments: [script.path], environment: Self.environment(),
                                         directory: FileManager.default.homeDirectoryForCurrentUser, input: payload)
        return try HelperProcess.decodeReply(data)
    }
    static func environment() -> [String: String] {
        let inherited = ProcessInfo.processInfo.environment
        var env = inherited.filter { key, _ in
            !key.hasPrefix("WEACON_") && !key.hasPrefix("DYLD_") && !key.hasPrefix("LD_")
                && !["NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE"].contains(key)
        }
        env["HOME"] = FileManager.default.homeDirectoryForCurrentUser.path
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        return env
    }
}
#endif
