import Foundation

// Test-only stdio harness. The Node test provides the WS transport to a real
// Agent and the temporary, owner-scoped device identity from the Platform test.
@main struct PluginStartup {
    typealias Row = [String: Any]
    static func rpc(_ args: Row) throws -> Row {
        try Task.checkCancellation()
        let data = try JSONSerialization.data(withJSONObject: args)
        try FileHandle.standardOutput.write(contentsOf: data + Data([10]))
        guard let text = readLine(), let answer = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? Row else {
            throw WeaconError.stale
        }
        return answer
    }

    @MainActor static func main() async throws {
        let channel = try rpc(["type": "linked"])
        guard let base = channel["base"] as? String, let home = channel["home"] as? String,
              let agentId = channel["agentId"] as? String, let binding = channel["binding"] as? String else {
            throw WeaconError.stale
        }
        let policy = try PlatformPolicy(base: base)
        let identity = try DeviceIdentity(owner: "owner", agentId: agentId, binding: binding, environment: base)
        let service = StartupPlugins(policy: policy, identity: identity, send: { url, body in
            guard url == policy.endpoint("/api/agents/\(identity.agentId)/action"), let body else { throw WeaconError.stale }
            return try rpc(body)
        }, home: URL(fileURLWithPath: home))
        for _ in 1...2 {
            var states: [String] = []
            let state = try await service.run(verify: {
                guard try rpc(["type": "verify"])["ok"] as? Bool == true else { throw WeaconError.stale }
            }, trustCodex: { path in
                guard try rpc(["type": "trust", "providerHome": path])["ok"] as? Bool == true else { throw WeaconError.stale }
            }, progress: { states.append($0.rawValue) })
            _ = try rpc(["type": "outcome", "states": states, "state": state.rawValue])
        }
    }
}
