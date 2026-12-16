import XCTest
@testable import WeaconCore

final class FileTrustTests: XCTestCase {
    func testStandardAdminWritableParents() {
        for path in ["/Applications", "/opt", "/opt/homebrew", "/opt/homebrew/Cellar/node/22/bin", "/usr/local", "/usr/local/lib/node_modules"] {
            XCTAssertTrue(FileTrustPolicy.parent(path: path, ownerTrusted: true, permissions: 0o775, adminGroup: true, rootOwned: false), path)
            XCTAssertFalse(FileTrustPolicy.parent(path: path, ownerTrusted: true, permissions: 0o777, adminGroup: true, rootOwned: true), path)
            XCTAssertFalse(FileTrustPolicy.parent(path: path, ownerTrusted: false, permissions: 0o775, adminGroup: true, rootOwned: false), path)
            XCTAssertFalse(FileTrustPolicy.parent(path: path, ownerTrusted: true, permissions: 0o775, adminGroup: false, rootOwned: true), path)
        }
    }
    func testBundleContentsAndPrivateParentsRemainStrict() {
        for path in ["/Applications/Weacon.app", "/Applications/Weacon.app/Contents/Resources",
                     "/opt/homebrew/Weacon.app/Contents", "/usr/local/Weacon.app/Contents",
                     "/home/owner/.weacon", "/untrusted"] {
            XCTAssertFalse(FileTrustPolicy.parent(path: path, ownerTrusted: true, permissions: 0o775, adminGroup: true, rootOwned: true), path)
            XCTAssertTrue(FileTrustPolicy.parent(path: path, ownerTrusted: true, permissions: 0o755, adminGroup: false, rootOwned: false), path)
        }
        XCTAssertTrue(FileTrustPolicy.parent(path: "/tmp", ownerTrusted: true, permissions: 0o1777, adminGroup: false, rootOwned: true))
        XCTAssertFalse(FileTrustPolicy.parent(path: "/untrusted", ownerTrusted: true, permissions: 0o1777, adminGroup: false, rootOwned: false))
    }
}
