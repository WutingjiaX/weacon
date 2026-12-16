import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// The running Agent owns both the plugin resources and the Provider Homes.
/// Never resolve an executable or a configuration directory from the renderer.
@MainActor public struct StartupPlugins {
    public enum State: String { case checking, installing, verifying, ready, needsTrust, repair, unavailable }
    public typealias Row = [String: Any]
    private let endpoint: URL
    private let identity: DeviceIdentity
    private let send: PortalClient.Send
    private let home: URL
    private let pause: () async throws -> Void
    private let invalid = WeaconError.invalid("无法确认本机插件状态。")
    private static let desktop = ["codex", "claude-code"]

    init(policy: PlatformPolicy, identity: DeviceIdentity, send: @escaping PortalClient.Send,
         home: URL = FileManager.default.homeDirectoryForCurrentUser,
         pause: @escaping () async throws -> Void = { try await Task.sleep(nanoseconds: 2_000_000_000) }) {
        self.identity = identity
        self.home = home
        self.endpoint = policy.endpoint("/api/agents/\(identity.agentId)/action")
        self.send = send
        self.pause = pause
    }

    private func action(_ name: String, providers: [String]? = nil) async throws -> Row {
        try Task.checkCancellation()
        var body: Row = ["type": name]
        if let providers { body["payload"] = ["providers": providers] }
        let response = try await send(endpoint, body)
        try Task.checkCancellation()
        guard response["agentId"] as? String == identity.agentId, response["ok"] as? Bool == true,
              let envelope = response["body"] as? Row, envelope["ok"] as? Bool == true,
              envelope["type"] as? String == name, let result = envelope["result"] as? Row else { throw invalid }
        return result
    }

    private func snapshot() async throws -> Row {
        // An in-flight operation has no live results. Wait for it rather than
        // treating its empty list as a missing installation.
        for attempt in 0...32 {
            let result = try await action("plugin-status")
            if (result["operation"] as? Row)?["status"] as? String != "running" { return result }
            guard attempt < 32 else { throw invalid }
            try await pause()
        }
        throw invalid
    }

    private func plugins(_ snapshot: Row) throws -> [String: Row] {
        guard let rows = snapshot["results"] as? [Row] else { throw invalid }
        var result: [String: Row] = [:]
        for row in rows {
            guard let name = row["provider"] as? String, Self.desktop.contains(name) else { continue }
            guard result[name] == nil, row["status"] is String else { throw invalid }
            result[name] = row
        }
        guard !result.isEmpty else { throw invalid }
        return result
    }

    private func needsInstall(_ row: Row) -> Bool {
        if row["cleanupPending"] as? Bool == true { return false }
        switch row["status"] as? String {
        case "installed", "not-installed": return true
        case "ready":
            // Old workers signal a superseded Hook as a ready result with a warning.
            return (row["message"] as? String)?.contains("newer adapter is available") == true
        default: return false
        }
    }

    // Agent 0.0.217 passes an explicit CODEX_HOME even on first use. Codex
    // exits before hooks/list if it doesn't exist. Never mkdir a remote path.
    private func prepareDefaultHome(_ row: Row?) throws {
        let directory = home.appendingPathComponent(".codex").path
        guard row?["status"] as? String == "not-installed",
              row?["providerHome"] as? String == directory else { return }
        guard mkdir(directory, 0o700) == 0 || errno == EEXIST else { throw invalid }
        var info = stat()
        guard lstat(directory, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              info.st_uid == getuid(), info.st_mode & 0o022 == 0 else { throw invalid }
    }

    public func run(verify: () async throws -> Void, trustCodex: (String) async throws -> Void,
                    progress: (State) -> Void) async throws -> State {
        progress(.checking)
        let first = try await snapshot()
        var rows = try plugins(first)
        let previous = first["operation"] as? Row
        let removed = previous?["actionType"] as? String == "plugin-uninstall"
            ? Set(previous?["providers"] as? [String] ?? []) : []
        let candidates = Self.desktop.filter { name in
            guard let row = rows[name], needsInstall(row) else { return false }
            return !(removed.contains(name) && row["status"] as? String == "not-installed")
        }
        if !candidates.isEmpty {
            let caps = try await action("aiagent-capabilities")
            guard caps["pluginManagement"] as? Int == 1, let providers = caps["providers"] as? Row else {
                return .unavailable
            }
            let targets = candidates.filter { (providers[$0] as? Row)?["available"] as? Bool == true }
            for name in candidates where !targets.contains(name) { rows[name] = nil }
            if !targets.isEmpty {
                // A login, device or binding may have changed during the CLI checks.
                try await verify()
                try Task.checkCancellation()
                if targets.contains("codex") { try prepareDefaultHome(rows["codex"]) }
                progress(.installing)
                do {
                    let receipt = try await action("plugin-install", providers: targets)
                    guard receipt["accepted"] as? Bool == true else { throw invalid }
                } catch WeaconError.login { throw WeaconError.login }
                catch {
                    // A lost ACK can still mean success. Never repeat a mutation here.
                    try Task.checkCancellation()
                }
                try await pause()
                let final = try plugins(try await snapshot())
                for name in rows.keys {
                    guard let result = final[name] else { throw invalid }
                    rows[name] = result
                }
            }
        }
        if let codex = rows["codex"], codex["status"] as? String == "needs-trust" {
            guard let home = codex["providerHome"] as? String, home.hasPrefix("/"),
                  codex["cleanupPending"] as? Bool != true else { return .needsTrust }
            try await verify()
            try Task.checkCancellation()
            progress(.verifying)
            do {
                try await trustCodex(home)
            } catch {
                try Task.checkCancellation()
                return .needsTrust
            }
            try Task.checkCancellation()
            // Only a fresh Agent check of the same installation can mark it ready.
            let final = try plugins(try await snapshot())
            guard final["codex"]?["providerHome"] as? String == home else { throw invalid }
            if final["codex"]?["status"] as? String == "needs-trust" { return .needsTrust }
            for name in rows.keys {
                guard let result = final[name] else { throw invalid }
                rows[name] = result
            }
        }
        if rows.isEmpty { return .unavailable }
        let enabled = rows.values.filter { $0["status"] as? String != "uninstalled" }
        if enabled.contains(where: { $0["status"] as? String != "ready" || needsInstall($0) }) { return .repair }
        return enabled.isEmpty ? .unavailable : .ready
    }
}
