import Foundation

/// One signed-in device. Only these projections cross the local WKWebView bridge.
@MainActor public final class PortalClient {
    public typealias Row = [String: Any]
    public typealias Send = (URL, Row?) async throws -> Row
    private let policy: PlatformPolicy
    private let identity: DeviceIdentity
    private let send: Send
    private var managed = Set<String>()
    private var folders = Set<String>()
    private var branches = [String: Set<String>]()
    private var readyRepos = Set<String>()
    private var creating = false
    private let invalid = WeaconError.invalid("工作区或参数无效，请刷新后重试。")
    private let failed = WeaconError.invalid("平台未返回有效的工作区数据，请重试。")

    public init(policy: PlatformPolicy, identity: DeviceIdentity, send: @escaping Send) {
        self.policy = policy
        self.identity = identity
        self.send = send
    }

    public convenience init(policy: PlatformPolicy, identity: DeviceIdentity, credential: SessionCredential) {
        let http = HTTPClient()
        self.init(policy: policy, identity: identity) { url, body in
            let (data, response) = try await http.request(url, method: body == nil ? "GET" : "POST", body: body,
                cookie: credential.header(policy: policy),
                timeout: body?["type"] as? String == "plugin-status" ? 75 : (body == nil ? 15 : 35))
            if response.statusCode == 401 { throw WeaconError.login }
            guard let result = try JSONSerialization.jsonObject(with: data) as? Row else {
                throw WeaconError.invalid("无法读取平台响应。")
            }
            if response.statusCode == 403 { throw WeaconError.invalid("当前账号没有本机工作区权限。") }
            return result
        }
    }

    public func startupPlugins() -> StartupPlugins {
        StartupPlugins(policy: policy, identity: identity, send: send)
    }

    private func url(_ path: String, _ params: [String: String] = [:]) -> URL {
        let endpoint = policy.endpoint(path)
        if params.isEmpty { return endpoint }
        var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)!
        parts.queryItems = params.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        return parts.url!
    }
    public func contains(_ task: String) -> Bool {
        managed.contains(task) || branches.values.contains { $0.contains(task) }
    }
    public func webURL(_ body: Row) throws -> URL {
        try DesktopMessage.validate(body, keys: ["op", "v", "page", "taskId", "chatId"])
        guard let page = body["page"] as? String,
              ["tasks", "devbox", "scheduled-tasks", "agents", "bots", "settings"].contains(page) else { throw invalid }
        if page == "tasks", let task = body["taskId"] as? String {
            guard contains(task) else { throw invalid }
            var params = ["task": task]
            if let chat = body["chatId"] as? String {
                guard Identifiers.uuid(chat) else { throw invalid }
                params["chat"] = chat
            }
            return url("/tasks", params)
        }
        guard body["taskId"] == nil, body["chatId"] == nil else { throw invalid }
        return url("/" + page, page == "devbox" ? ["machine": identity.agentId] : [:])
    }

    private func layer(_ level: String, folder: String? = nil, task: String? = nil) async throws -> [Row] {
        var query = ["level":level, "agentId":identity.agentId, "limit":"100"]
        query["folderId"] = folder
        query["taskId"] = task
        var rows: [Row] = []
        var seen = Set<String>()
        while true {
            let page = try await send(url("/api/tasks/local-tree", query), nil)
            guard page["ok"] as? Bool == true, let items = page["items"] as? [Row] else { throw failed }
            rows.append(contentsOf: items)
            guard let next = page["nextCursor"] as? String else { return rows }
            guard next.range(of: #"^[0-9]{1,20}$"#, options: .regularExpression) != nil,
                  seen.insert(next).inserted else { throw failed }
            query["after"] = next
        }
    }

    private func owned(_ row: Row) -> Bool { row["owner_sso_id"] as? String == identity.owner }
    private func task(_ row: Row, local: Bool) -> Row? {
        guard owned(row), row["agent_id"] as? String == identity.agentId,
              row["workspace_kind"] as? String == (local ? "local" : "task"),
              row["archived_at"] as? String == nil, row["archive_job_id"] as? String == nil,
              let id = row["task_id"] as? String, Identifiers.task(id) else { return nil }
        let status = row["status"] as? String ?? ""
        let setup = row["setup_status"] as? String ?? ""
        let worktree = row["worktree_status"] as? String
        let ready = status == "ready" && (local || (worktree == "ready" &&
            !["pending", "failed"].contains(setup) && !(setup == "running" && (row["setup_blocking"] as? NSNumber)?.boolValue != false)))
        let state = ready ? "ready" : (status == "failed" || setup == "failed" || worktree == "failed" ? "failed" : "creating")
        let repos = (row["repos"] as? [Row] ?? []).compactMap { $0["name"] as? String }
        return ["id": id, "name": row["name"] as? String ?? id, "state": state,
                "branch": row["branch_name"] as? String ?? "", "repos": local ? [] : repos,
                "pinned": row["pinned_at"] is String, "local": local, "updated": row["updated_at"] as? String ?? ""]
    }

    private func chats(_ rows: [Row], task: String) -> [Row] {
        rows.compactMap { row in
            guard owned(row), row["task_id"] as? String == task,
                  let id = row["chat_id"] as? String, Identifiers.uuid(id),
                  let provider = row["provider"] as? String, let kind = row["chat_kind"] as? String,
                  kind != "temporary-chat" else { return nil }
            return ["id": id, "taskId": task, "provider": provider, "title": row["title"] as? String ?? "",
                    "native": kind == "local-chat" && ["codex", "claude-code"].contains(provider),
                    "state": row["run_state"] as? String ?? "idle",
                    "updated": (row["last_user_message_at"] ?? NSNull()) as? String ?? row["created_at"] as? String ?? ""]
        }
    }

    private func repos() async throws -> [Row] {
        let response = try await send(url("/api/agents/\(identity.agentId)/action"), ["type":"repo-list"])
        guard response["ok"] as? Bool == true, let body = response["body"] as? Row, body["ok"] as? Bool == true,
              let result = body["result"] as? Row else { throw WeaconError.invalid("无法获取本机仓库，请检查连接。") }
        let busy = Set(result["busyRepos"] as? [String] ?? [])
        var rows = result["repoDetails"] as? [Row] ?? []
        if rows.isEmpty { rows = (result["repos"] as? [String] ?? []).map { ["name":$0, "status":"ready"] } }
        let items: [Row] = rows.compactMap { row in
            guard let name = row["name"] as? String, !name.isEmpty else { return nil }
            return ["name":name, "branch":row["defaultBranch"] as? String ?? "",
                    "available":row["status"] as? String == "ready" && !busy.contains(name)]
        }
        readyRepos = Set(items.filter { $0["available"] as? Bool == true }.compactMap { $0["name"] as? String })
        return items
    }

    private func create(_ body: Row) async throws -> Row {
        try DesktopMessage.validate(body, keys: ["v", "op", "name", "description", "featureId", "repos"])
        guard !creating, let name = (body["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !name.isEmpty, name.count <= 128, let repos = body["repos"] as? [Row] else { throw invalid }
        var names = Set<String>(), paths = Set<String>()
        let specs = try repos.map { item -> [String:String] in
            guard Set(item.keys) == ["name", "branch", "targetPath"], let repo = item["name"] as? String,
                  readyRepos.contains(repo), names.insert(repo).inserted,
                  let branch = item["branch"] as? String, !branch.isEmpty, branch.count <= 255,
                  let path = item["targetPath"] as? String, !path.isEmpty, !path.hasPrefix("/"), !path.contains("\\"),
                  !path.split(separator: "/").contains("..") else { throw invalid }
            let normalized = path.split(separator: "/").filter { $0 != "." }.joined(separator: "/")
            guard !normalized.isEmpty, paths.insert(normalized).inserted else { throw invalid }
            return ["name":repo, "branch":branch, "targetPath":"./" + normalized]
        }
        var payload: Row = ["name":name, "agentId":identity.agentId, "repos":specs]
        for field in ["description", "featureId"] {
            if let value = body[field] as? String, !value.isEmpty {
                guard value.count <= (field == "featureId" ? 200 : 2000) else { throw invalid }
                payload[field] = value
            }
        }
        creating = true
        defer { creating = false }
        let response: Row
        do { response = try await send(url("/api/tasks"), payload) }
        catch WeaconError.login { throw WeaconError.login }
        catch { throw WeaconError.invalid("创建结果尚未确认。请先刷新工作区核对任务，避免重复创建。") }
        guard let id = response["taskId"] as? String, Identifiers.task(id) else {
            throw WeaconError.invalid("创建未确认，请检查本机连接、仓库和分支后刷新。")
        }
        return ["id":id, "accepted":response["ok"] as? Bool == true, "unknown":response["status"] as? Int == 504]
    }

    public func handle(_ body: Row) async throws -> Row {
        let op = body["op"] as? String
        if op == "createTask" { return try await create(body) }
        let inputs: Set<String> = op == "branches" ? ["folderId"] : op == "chats" ? ["taskId"] : []
        try DesktopMessage.validate(body, keys: inputs.union(["op", "v"]))
        switch op {
        case "tasks":
            let response = try await send(url("/api/tasks", ["agentId": identity.agentId]), nil)
            guard response["ok"] as? Bool == true, let rows = response["tasks"] as? [Row] else { throw failed }
            let items = rows.compactMap { task($0, local: false) }
            managed = Set(items.compactMap { $0["id"] as? String })
            return ["items":items]
        case "folders":
            let rows = try await layer("folders")
            let items: [Row] = rows.compactMap { row in
                guard row["agentId"] as? String == identity.agentId, let id = row["folderId"] as? String,
                      !id.isEmpty, row["archivedAt"] as? String == nil else { return nil }
                return ["id":id, "name":row["name"] as? String ?? id]
            }
            folders = Set(items.compactMap { $0["id"] as? String })
            branches = branches.filter { folders.contains($0.key) }
            return ["items":items]
        case "branches":
            guard let folder = body["folderId"] as? String, folders.contains(folder) else { throw invalid }
            let rows = try await layer("branches", folder: folder)
            guard folders.contains(folder) else { throw WeaconError.stale }
            let items: [Row] = rows.compactMap { row in
                guard let raw = row["task"] as? Row, var item = task(raw, local: true) else { return nil }
                item["branch"] = row["branchName"] as? String ?? ""
                item["count"] = row["chatCount"] as? Int ?? 0
                return item
            }
            branches[folder] = Set(items.compactMap { $0["id"] as? String })
            return ["items":items.reversed().map { $0 }]
        case "chats":
            guard let task = body["taskId"] as? String, Identifiers.task(task), contains(task) else { throw invalid }
            let rows: [Row]
            if let folder = branches.first(where: { $0.value.contains(task) })?.key {
                rows = try await layer("chats", folder: folder, task: task)
            } else {
                let response = try await send(url("/api/tasks/\(task)/chats"), nil)
                guard response["ok"] as? Bool == true, let items = response["chats"] as? [Row] else { throw failed }
                rows = items
            }
            guard contains(task) else { throw WeaconError.stale }
            return ["items":chats(rows, task: task)]
        case "repos": return ["items": try await repos()]
        default: throw invalid
        }
    }
}
