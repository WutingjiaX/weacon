import XCTest
@testable import WeaconCore

final class StartupPluginTests: XCTestCase {
    typealias Row = [String: Any]
    @MainActor private final class Fixture {
        var calls: [String] = []
        var mutations: [[String]] = []
        var capabilities = ["codex":true, "claude-code":true]
        var snapshots: [Row] = []
        var loseACK = false
        var checked = false
        var failVerify = false
        var reviews: [String] = []
        var refuseTrust = false
        var home = URL(fileURLWithPath: "/nonexistent")
        var progress: [StartupPlugins.State] = []
        func run() async throws -> StartupPlugins.State {
            let policy = try PlatformPolicy(base:"https://example.test/weacon")
            let identity = try DeviceIdentity(owner:"alice",agentId:"mac",binding:String(repeating:"a", count:64),
                                              environment:policy.base.absoluteString)
            let service = StartupPlugins(policy:policy,identity:identity,send: { [self] url,body in
                XCTAssertEqual(url.absoluteString,"https://example.test/weacon/api/agents/mac/action")
                let op = try XCTUnwrap(body?["type"] as? String)
                calls.append(op)
                let result: Row
                switch op {
                case "plugin-status":
                    guard !snapshots.isEmpty else { throw WeaconError.invalid("unexpected poll") }
                    result = snapshots.removeFirst()
                case "aiagent-capabilities":
                    result = ["pluginManagement":1,"providers":capabilities.mapValues { ["available":$0] }]
                case "plugin-install":
                    XCTAssertTrue(checked)
                    let payload = try XCTUnwrap(body?["payload"] as? Row)
                    XCTAssertEqual(Set(payload.keys),["providers"])
                    mutations.append(try XCTUnwrap(payload["providers"] as? [String]))
                    if loseACK { throw WeaconError.invalid("unknown") }
                    result = ["accepted":true, "actionId":"one"]
                default: throw WeaconError.invalid("unexpected action")
                }
                return ["agentId":"mac", "ok":true, "body":["ok":true, "type":op, "result":result] as Row] as Row
            },home:home,pause:{})
            return try await service.run(verify:{
                checked = true
                if failVerify { throw WeaconError.stale }
            },trustCodex:{ home in
                XCTAssertTrue(self.checked)
                self.reviews.append(home)
                if self.refuseTrust { throw WeaconError.stale }
            },progress:{progress.append($0)})
        }
    }
    private func row(_ provider: String, _ status: String, _ message: String = "") -> Row {
        ["provider": provider, "status": status, "message": message, "providerHome": "/user/." + provider]
    }

    @MainActor func testMissingAndPreviousBindingAreRepairedAndVerified() async throws {
        let f = Fixture()
        f.snapshots = [
            ["results":[row("codex","installed","Device binding changed; rerun weacon-agent plugin install"),
                        row("claude-code","not-installed"),row("traex","installed"),row("pi","not-installed")]],
            ["operation":["status":"running"],"results":[]],
            ["results":[row("codex","needs-trust"),row("claude-code","ready")]],
            ["results":[row("codex","ready"),row("claude-code","ready")]],
        ]
        let state = try await f.run()
        XCTAssertEqual(state,.ready)
        XCTAssertEqual(f.reviews,["/user/.codex"])
        XCTAssertEqual(f.mutations,[["codex", "claude-code"]])
        XCTAssertEqual(f.progress,[.checking, .installing, .verifying])
        XCTAssertEqual(f.calls,["plugin-status","aiagent-capabilities","plugin-install","plugin-status","plugin-status","plugin-status"])
    }

    @MainActor func testCurrentPluginsAreNotRewrittenAndTrustFailureIsVisible() async throws {
        let f = Fixture()
        f.snapshots = [["results":[row("codex","ready"),row("claude-code","ready")]],
                       ["results":[row("codex","needs-trust"),row("claude-code","uninstalled")]]]
        let first = try await f.run()
        XCTAssertTrue(f.reviews.isEmpty)
        f.refuseTrust = true
        let second = try await f.run()
        XCTAssertEqual(f.reviews, ["/user/.codex"])
        XCTAssertEqual(first,.ready)
        XCTAssertEqual(second,.needsTrust)
        XCTAssertEqual(f.calls,["plugin-status","plugin-status"])
        XCTAssertTrue(f.mutations.isEmpty)
    }

    @MainActor func testTrustAlwaysChecksLiveStatusAndCannotChangeHomes() async throws {
        let f = Fixture()
        let waiting = ["results":[row("codex","needs-trust")]]
        f.snapshots = [waiting, waiting]
        let state = try await f.run()
        XCTAssertEqual(state,.needsTrust)
        XCTAssertEqual(f.reviews,["/user/.codex"])
        XCTAssertTrue(f.mutations.isEmpty)
        var another = row("codex","ready")
        another["providerHome"] = "/other"
        f.snapshots = [waiting, ["results":[another]]]
        do { _ = try await f.run(); XCTFail("home changed") } catch {}
        f.failVerify = true
        f.snapshots = [waiting]
        do { _ = try await f.run(); XCTFail("stale owner") } catch {}
        XCTAssertEqual(f.reviews.count, 2)
    }

    @MainActor func testDoNotTrustDisabledOrUninstalledPlugins() async throws {
        let f = Fixture()
        f.snapshots = [["results":[row("codex","unsupported"),row("claude-code","ready")]],
                       ["results":[row("codex","uninstalled"),row("claude-code","ready")]]]
        let first = try await f.run()
        let second = try await f.run()
        XCTAssertEqual(first,.repair)
        XCTAssertEqual(second,.ready)
        XCTAssertTrue(f.reviews.isEmpty && f.mutations.isEmpty)
    }

    @MainActor func testFreshCodexHomeIsPrivateAndOnlyCreatedForVerifiedDefault() async throws {
        let f = Fixture()
        let fm = FileManager.default
        f.home = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: f.home, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: f.home) }
        let directory = f.home.appendingPathComponent(".codex").path
        let other = f.home.appendingPathComponent("other").path
        var fresh = row("codex", "not-installed")
        fresh["providerHome"] = directory
        f.snapshots = [["results":[fresh]]]
        f.failVerify = true
        do { _ = try await f.run(); XCTFail("wrong account") } catch {}
        XCTAssertFalse(fm.fileExists(atPath: directory))
        f.failVerify = false
        f.snapshots = [["results":[fresh]], ["results":[row("codex","ready")]]]
        _ = try await f.run()
        let attributes = try fm.attributesOfItem(atPath: directory)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o700)
        try fm.removeItem(atPath: directory)
        try fm.createSymbolicLink(atPath: directory, withDestinationPath: other)
        f.snapshots = [["results":[fresh]]]
        do { _ = try await f.run(); XCTFail("symlink") } catch {}
        XCTAssertEqual(f.mutations.count, 1)
        fresh["providerHome"] = other
        f.snapshots = [["results":[fresh]], ["results":[row("codex","ready")]]]
        _ = try await f.run()
        XCTAssertFalse(fm.fileExists(atPath: other))
    }

    @MainActor func testStaleAdapterWithLostACKAndAbsentCLI() async throws {
        let f = Fixture()
        f.capabilities["claude-code"] = false
        f.loseACK = true
        f.snapshots = [
            ["results":[row("codex","ready","The installed immutable adapter remains active; a newer adapter is available through plugin install"),
                        row("claude-code","not-installed")]],
            ["results":[row("codex","ready")]],
        ]
        let state = try await f.run()
        XCTAssertEqual(state,.ready)
        XCTAssertEqual(f.mutations,[["codex"]])
    }

    @MainActor func testRejectsStaleBindingAndDoesNotUndoRemoval() async throws {
        let f = Fixture()
        f.failVerify = true
        f.snapshots = [["results":[row("codex","installed")]]]
        do { _ = try await f.run(); XCTFail("expected stale binding") } catch { XCTAssertEqual(error as? WeaconError,.stale) }
        f.snapshots = [["results":[row("codex","not-installed"),row("claude-code","uninstalled")],
                        "operation":["actionType":"plugin-uninstall","providers":["codex"],"status":"done"] as Row]]
        _ = try await f.run()
        XCTAssertTrue(f.mutations.isEmpty)
    }
}
