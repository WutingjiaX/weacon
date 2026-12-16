import XCTest
@testable import WeaconCore

final class TerminalLifecycleTests: XCTestCase {
    func testLiveResumePrecedesOldReceipt() {
        XCTAssertTrue(TerminalLifecyclePolicy.precedes(active: true, order: 3, otherActive: false, otherOrder: 4))
        XCTAssertFalse(TerminalLifecyclePolicy.precedes(active: false, order: 4, otherActive: true, otherOrder: 3))
        XCTAssertTrue(TerminalLifecyclePolicy.precedes(active: true, order: 4, otherActive: true, otherOrder: 3))
        XCTAssertTrue(TerminalLifecyclePolicy.precedes(active: false, order: 4, otherActive: false, otherOrder: 3))
    }
    func testSameRouteChangesPreserveSelectionAndWrongRouteRejects() throws {
        let policy = try PlatformPolicy(base: "https://example.test/weacon")
        let same = URL(string: "https://example.test/weacon/tasks?task=a&view=board&boardTab=work")!
        XCTAssertTrue(policy.matchesTerminalSelection(same, task: "a", key: "request"))
        XCTAssertFalse(policy.matchesTerminalSelection(URL(string: "https://example.test/weacon/tasks?task=b")!, task: "a", key: "request"))
        XCTAssertFalse(policy.matchesTerminalSelection(policy.endpoint("/devbox"), task: "a", key: "request"))
    }
}
