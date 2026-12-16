import XCTest
#if canImport(CoreGraphics)
import CoreGraphics
#endif
@testable import WeaconCore

final class TerminalTests: XCTestCase {
    let id = "12345678-1234-1234-1234-123456789abc"
    let binding = String(repeating: "a", count: 64)
    let token = String(repeating: "b", count: 43)
    var body: [String: Any] { ["v": 1, "op": "start", "taskId": "task_1", "provider": "codex", "requestId": id] }
    func identity(owner: String = "owner") throws -> DeviceIdentity {
        try DeviceIdentity(owner: owner, agentId: id, binding: binding, environment: "https://example.test/weacon")
    }
    func decode<T: Decodable>(_ type: T.Type, _ value: [String: Any]) throws -> T {
        try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: value))
    }
    func testRejectArbitraryCommandsAndInvalidTargets() throws {
        XCTAssertEqual(try TerminalStart(body).payload, ["provider": "codex", "requestId": id])
        for (key, value) in [("node", "/bin/sh"), ("command", "rm"), ("cwd", "/tmp"), ("env", "X=Y"),
                             ("provider", "dsh"), ("taskId", "../x"), ("requestId", "bad"), ("repo", "../repo")] {
            var bad = body; bad[key] = value
            XCTAssertThrowsError(try TerminalStart(bad), key)
        }
        var boolVersion = body; boolVersion["v"] = true
        XCTAssertThrowsError(try TerminalStart(boolVersion))
        var nullRepo = body; nullRepo["repo"] = NSNull()
        XCTAssertThrowsError(try TerminalStart(nullRepo))
        var resume = body; resume["chatId"] = id
        XCTAssertEqual(try TerminalStart(resume).key, id)
        resume["repo"] = "repo"
        XCTAssertThrowsError(try TerminalStart(resume))
    }
    func testGeometryOcclusionAndResize() throws {
        var layout: [String: Any] = ["v": 1, "op": "layout", "taskId": "task_1", "key": id, "width": 1000, "height": 800,
                                    "rect": ["x": 100, "y": 120, "w": 600, "h": 500]]
        let parsed = try TerminalLayout(layout)
        XCTAssertEqual(parsed.nativeRect(viewSize: CGSize(width: 1000, height: 800)), CGRect(x: 100, y: 180, width: 600, height: 500))
        XCTAssertNil(parsed.nativeRect(viewSize: CGSize(width: 900, height: 800)))
        layout["rect"] = NSNull()
        XCTAssertNil(try TerminalLayout(layout).rect)
        layout["rect"] = ["x": 0, "y": 0, "w": 9999, "h": 400]
        XCTAssertThrowsError(try TerminalLayout(layout))
        layout["rect"] = ["x": 0, "y": 0, "w": Double.infinity, "h": 400]
        XCTAssertThrowsError(try TerminalLayout(layout))
        layout["rect"] = ["x": true, "y": 0, "w": 200, "h": 400]
        XCTAssertThrowsError(try TerminalLayout(layout))
    }
    func testBrokerAddressAndIdentity() throws {
        let input: [String: Any] = ["url": "http://127.0.0.1:12345", "token": token, "pid": 123,
                                    "transport": "reverse-ws", "weaconUrl": "https://example.test/weacon", "bindingFingerprint": binding]
        XCTAssertNoThrow(try decode(BrokerControl.self, input).validate(identity: identity()))
        for badURL in ["http://localhost:12345", "http://127.0.0.1:65536", "http://127.0.0.1:12345/path",
                       "http://user@127.0.0.1:12345", "http://127.0.0.1:12345?x=1", "http://192.168.1.1:12345"] {
            var bad = input; bad["url"] = badURL
            XCTAssertThrowsError(try decode(BrokerControl.self, bad).validate(identity: identity()), badURL)
        }
        var status: [String: Any] = ["ok": true, "version": 1, "desktopTerminal": true, "connected": true, "ownerSsoId": "owner",
                                    "bindingRejected": false, "agentId": id, "environment": "https://example.test/weacon", "binding": binding, "available": true]
        XCTAssertNoThrow(try decode(BrokerStatus.self, status).validate(identity: identity()))
        for key in ["desktopTerminal", "connected", "available"] {
            var bad = status; bad[key] = false
            XCTAssertThrowsError(try decode(BrokerStatus.self, bad).validate(identity: identity()))
        }
        status["ownerSsoId"] = "other"
        XCTAssertThrowsError(try decode(BrokerStatus.self, status).validate(identity: identity()))
    }
    func testGrantReceiptAndPrepareSources() throws {
        let start = try TerminalStart(body)
        var receipt: [String: Any] = ["ok": true, "requestId": id, "phase": "authorized", "agentId": id, "grant": token]
        XCTAssertNoThrow(try decode(LaunchReceipt.self, receipt).validate(start: start, identity: identity(), initial: true))
        receipt["requestId"] = "87654321-1234-1234-1234-123456789abc"
        XCTAssertThrowsError(try decode(LaunchReceipt.self, receipt).validate(start: start, identity: identity(), initial: true))
        receipt["requestId"] = id; receipt["phase"] = "registered"
        XCTAssertThrowsError(try decode(LaunchReceipt.self, receipt).validate(start: start, identity: identity(), initial: true))
        let plan: [String: Any] = ["ok": true, "taskId": "task_1", "provider": "codex", "binding": binding,
                                  "ticket": token, "cwd": "/home/owner/task", "node": "/usr/local/bin/node", "wrapper": "/opt/weacon-agent/dist/cli.js"]
        XCTAssertNoThrow(try decode(TerminalPrepared.self, plan).validate(start: start, identity: identity()))
        for (key, value) in [("provider", "claude-code"), ("binding", String(repeating: "c", count: 64)),
                             ("node", "/bin/sh"), ("wrapper", "/tmp/arbitrary.js"), ("cwd", "/home/../tmp")] {
            var bad = plan; bad[key] = value
            XCTAssertThrowsError(try decode(TerminalPrepared.self, bad).validate(start: start, identity: identity()))
        }
    }
    func testLegacyAgentIDsAndEnvironmentTrailingSlash() throws {
        let legacy = "my-mac_2024"
        let identity = try DeviceIdentity(owner: "owner", agentId: legacy, binding: binding, environment: "https://example.test/weacon")
        XCTAssertEqual(try decode(LinkReply.self, ["state": "ready", "agentId": legacy, "binding": binding]).checked().state, .ready)
        let control: [String: Any] = ["url": "http://127.0.0.1:12345", "token": token, "pid": 123,
            "transport": "reverse-ws", "weaconUrl": "https://example.test/weacon///", "bindingFingerprint": binding]
        XCTAssertNoThrow(try decode(BrokerControl.self, control).validate(identity: identity))
        var status: [String: Any] = ["ok": true, "version": 1, "desktopTerminal": true, "connected": true,
            "ownerSsoId": "owner", "bindingRejected": false, "agentId": legacy,
            "environment": "https://example.test/weacon/", "binding": binding, "available": true]
        XCTAssertNoThrow(try decode(BrokerStatus.self, status).validate(identity: identity))
        for environment in ["https://example.test", "https://example.test/weacon2", "https://other.test/weacon", "https://example.test/weacon?x=1"] {
            status["environment"] = environment
            XCTAssertThrowsError(try decode(BrokerStatus.self, status).validate(identity: identity))
        }
        for invalid in ["", "../mac", String(repeating: "x", count: 65), "mac space", "mac\\n"] {
            XCTAssertThrowsError(try DeviceIdentity(owner: "owner", agentId: invalid, binding: binding, environment: "https://example.test/weacon"))
        }
        XCTAssertFalse(Identifiers.uuid(legacy))
    }
    func testHelperReadyRequiresBothDeviceProofs() throws {
        XCTAssertEqual(try decode(LinkReply.self, ["state": "ready", "agentId": id, "binding": binding]).checked().state, .ready)
        for bad in [["state": "ready"], ["state": "ready", "agentId": id], ["state": "connected"],
                    ["state": "ready", "agentId": id, "binding": "bad"]] {
            XCTAssertThrowsError(try decode(LinkReply.self, bad).checked())
        }
        XCTAssertEqual(try decode(LinkReply.self, ["state": "unbound"]).checked().state, .unbound)
    }
}
