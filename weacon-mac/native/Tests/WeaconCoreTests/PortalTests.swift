import XCTest
@testable import WeaconCore

final class PortalTests: XCTestCase {
    typealias Row = [String:Any]
    @MainActor private func client(_ send: @escaping PortalClient.Send) throws -> PortalClient {
        let base = "https://weacon.example/dev/test"
        return try PortalClient(policy: PlatformPolicy(base: base), identity: DeviceIdentity(
            owner: "alice", agentId: "alice-mac", binding: String(repeating: "b", count: 64), environment: base), send: send)
    }
    private let task: Row = ["task_id":"my-task", "owner_sso_id":"alice", "agent_id":"alice-mac", "name":"My Task",
                             "workspace_kind":"task", "status":"ready", "worktree_status":"ready", "repos":[["name":"project"]]]
    private let chatID = "2d6b227b-7926-446b-9224-20f62cb4eaa8"

    @MainActor func testOnlyThisDeviceOwnedTasksAndScopedChatMetadataCrossTheBridge() async throws {
        let chat: Row = ["chat_id":chatID, "task_id":"my-task", "provider":"codex", "chat_kind":"local-chat",
                         "owner_sso_id":"alice", "session_id":"private-session", "settings_json":["private":"secret"]]
        var hits = 0
        let portal = try client { [self] url, payload in
            hits += 1
            XCTAssertNil(payload)
            if url.path.hasSuffix("/tasks") {
                XCTAssertEqual(url.absoluteString, "https://weacon.example/dev/test/api/tasks?agentId=alice-mac")
                let others: [Row] = [["owner_sso_id":"other"],["agent_id":"other"],["archived_at":"2026-01-01"],
                                     ["workspace_kind":"feature"]]
                return ["ok":true, "tasks":[task] + others.map { task.merging($0) { _,new in new } }]
            }
            XCTAssertEqual(url.path, "/dev/test/api/tasks/my-task/chats")
            return ["ok":true,"chats":[chat, chat.merging(["owner_sso_id":"bob"]) { _,new in new },
                    chat.merging(["task_id":"wrong"]) { _,new in new }, chat.merging(["chat_kind":"task-chat"]) { _,new in new }]]
        }
        for bad: Row in [["op":"tasks", "agentId":"other"], ["op":"chats","taskId":"my-task"], ["op":"branches","folderId":"other"]] {
            do { _ = try await portal.handle(bad.merging(["v":1]) { old,_ in old }); XCTFail("unexpectedly authorized") } catch {}
        }
        XCTAssertEqual(hits, 0)
        let tasks = try await portal.handle(["v":1,"op":"tasks"])
        XCTAssertEqual((tasks["items"] as? [Row])?.count, 1)
        let result = try await portal.handle(["v":1, "op":"chats", "taskId":"my-task"])
        let chats = try XCTUnwrap(result["items"] as? [Row])
        XCTAssertEqual(chats.compactMap { $0["native"] as? Bool }, [true, false])
        XCTAssertNil(chats.first?["session_id"])
        XCTAssertNil(chats.first?["settings_json"])
        XCTAssertThrowsError(try portal.webURL(["v":1,"op":"web","page":"../tasks"]))
        XCTAssertThrowsError(try portal.webURL(["v":1,"op":"web","page":"tasks","taskId":"other"]))
        let link = try portal.webURL(["v":1,"op":"web","page":"tasks","taskId":"my-task","chatId":chatID])
        XCTAssertEqual(link.absoluteString,"https://weacon.example/dev/test/tasks?chat=\(chatID)&task=my-task")
    }

    @MainActor func testLocalFoldersUseParentScopeAndPageBeforePublishing() async throws {
        var calls = [String]()
        let portal = try client { [self] url,_ in
            let params = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!
            func value(_ key: String) -> String? { params.first { $0.name == key }?.value }
            XCTAssertEqual(value("agentId"),"alice-mac")
            let level = value("level")!
            calls.append(level)
            if level == "folders" {
                if value("after") == nil { return ["ok":true,"items":[],"nextCursor":"5"] }
                XCTAssertEqual(value("after"),"5")
                return ["ok":true,"items":[["agentId":"alice-mac","folderId":"local","name":"Mac folder","cwdAbsolute":"/private"]]]
            }
            XCTAssertEqual(value("folderId"),"local")
            if level == "branches" {
                var branch = task
                branch["workspace_kind"] = "local"
                return ["ok":true, "items":[["task":branch,"branchName":"feature","chatCount":3]]]
            }
            XCTAssertEqual(value("taskId"),"my-task")
            return ["ok":true,"items":[]]
        }
        let folders = try await portal.handle(["op":"folders","v":1])
        XCTAssertEqual((folders["items"] as? [Row])?.count,1)
        XCTAssertNil((folders["items"] as? [Row])?.first?["cwdAbsolute"])
        let branches = try await portal.handle(["op":"branches","v":1,"folderId":"local"])
        XCTAssertEqual((branches["items"] as? [Row])?.first?["branch"] as? String,"feature")
        _ = try await portal.handle(["op":"chats","v":1,"taskId":"my-task"])
        XCTAssertEqual(calls,["folders","folders","branches","chats"])
    }

    @MainActor func testTaskCreationUsesPlatformAndNeverReplaysUnknownReceipt() async throws {
        var created = [Row]()
        let portal = try client { url,body in
            let data = try XCTUnwrap(body)
            if url.path.hasSuffix("/action") {
                XCTAssertEqual(url.path,"/dev/test/api/agents/alice-mac/action")
                XCTAssertEqual(data["type"] as? String,"repo-list")
                return ["ok":true,"body":["ok":true,"result":["repoDetails":[["name":"project","status":"ready","defaultBranch":"trunk"],
                    ["name":"busy","status":"ready"]],"busyRepos":["busy"]]]]
            }
            XCTAssertEqual(url.path,"/dev/test/api/tasks")
            created.append(data)
            return ["ok":false,"taskId":"created-id","status":504]
        }
        let spec = ["name":"project","branch":"trunk","targetPath":"./app"]
        let create: Row = ["op":"createTask","v":1,"name":" Demo ", "featureId":"topic","repos":[spec]]
        _ = try await portal.handle(["op":"repos","v":1])
        for extra: Row in [["agentId":"evil"],["repos":[spec,spec]],["repos":[spec.merging(["targetPath":"../app"]) { _,new in new }]],
                            ["repos":[spec.merging(["name":"busy"]) { _,new in new }]]] {
            do { _ = try await portal.handle(create.merging(extra) { _,new in new }); XCTFail("expected rejection") } catch {}
        }
        let receipt = try await portal.handle(create)
        XCTAssertEqual(receipt["unknown"] as? Bool,true)
        XCTAssertEqual(created.count,1)
        XCTAssertEqual(created.first?["agentId"] as? String,"alice-mac")
        XCTAssertEqual(created.first?["repos"] as? [[String:String]], [spec])
        XCTAssertEqual(created.first?["name"] as? String, "Demo")
    }
}
