import Foundation
import XCTest
@testable import WeaconCore

final class SessionFileTests: XCTestCase {
    private let key = String(repeating: "a", count: 64)
    private let policy = try! PlatformPolicy(base: "https://example.test/weacon")
    private let credential = SessionCredential(value: "test.session.only", expires: Date().addingTimeInterval(300))

    private func temporaryHome() throws -> URL {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
        addTeardownBlock { try? FileManager.default.removeItem(at: home) }
        return home
    }
    private func mode(_ url: URL) throws -> Int {
        let attr = try FileManager.default.attributesOfItem(atPath: url.path)
        return try XCTUnwrap(attr[.posixPermissions] as? NSNumber).intValue
    }
    func testPrivateAtomicSessionAndLogout() throws {
        let home = try temporaryHome()
        let file = SessionFile(policy: policy, home: home, digest: key)
        let folder = home.appendingPathComponent(".weacon/mac-sessions")
        let target = folder.appendingPathComponent(key + ".json")
        XCTAssertNil(try file.load())
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
        try file.save(credential)
        XCTAssertEqual(try mode(folder), 0o700)
        XCTAssertEqual(try mode(target), 0o600)
        let oldReader = try FileHandle(forReadingFrom: target)
        defer { try? oldReader.close() }
        let next = SessionCredential(value: "new.value", expires: credential.expires)
        try file.save(next)
        let old = try oldReader.readToEnd() ?? Data()
        XCTAssertTrue(String(decoding: old, as: UTF8.self).contains(credential.value))
        XCTAssertEqual(try file.load(), next)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path), [key + ".json"])
        try file.clear()
        try file.clear()
        XCTAssertNil(try file.load())
        XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
    }

    func testExpiryCorruptionAndWrongScopeNeverRestore() throws {
        let home = try temporaryHome()
        let file = SessionFile(policy: policy, home: home, digest: key)
        let target = home.appendingPathComponent(".weacon/mac-sessions/" + key + ".json")
        try file.save(credential)
        let other = try PlatformPolicy(base: "https://example.test/dev")
        XCTAssertNil(try SessionFile(policy: other, home: home, digest: key).load())
        try file.save(credential)
        let otherCookie = try PlatformPolicy(base: policy.base.absoluteString, cookieName: "another")
        XCTAssertNil(try SessionFile(policy: otherCookie, home: home, digest: key).load())
        try file.save(credential)
        try Data("invalid".utf8).write(to: target)
        XCTAssertNil(try file.load())
        XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
        let expired = SessionCredential(value: "old", expires: .distantPast)
        XCTAssertThrowsError(try file.save(expired))
        try file.save(credential)
        var entry = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: target)) as? [String: Any])
        entry["credential"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(expired))
        try JSONSerialization.data(withJSONObject: entry).write(to: target)
        XCTAssertNil(try file.load())
        XCTAssertFalse(FileManager.default.fileExists(atPath: target.path))
    }

    func testRefusesSymlinksSharedPermissionsAndHardLinks() throws {
        let home = try temporaryHome()
        let file = SessionFile(policy: policy, home: home, digest: key)
        let folder = home.appendingPathComponent(".weacon/mac-sessions")
        let target = folder.appendingPathComponent(key + ".json")
        let outside = home.appendingPathComponent("other")
        let fm = FileManager.default
        try file.save(credential)
        try fm.setAttributes([.posixPermissions:0o644], ofItemAtPath:target.path)
        XCTAssertThrowsError(try file.load())
        try file.save(credential)
        try fm.linkItem(at: target, to: outside)
        XCTAssertThrowsError(try file.load())
        try file.clear()
        try fm.createSymbolicLink(at: target, withDestinationURL: outside)
        XCTAssertThrowsError(try file.load())
        try file.save(SessionCredential(value:"updated", expires: credential.expires))
        XCTAssertTrue(String(decoding: try Data(contentsOf: outside), as: UTF8.self).contains(credential.value))
        try fm.setAttributes([.posixPermissions:0o755], ofItemAtPath:folder.path)
        XCTAssertThrowsError(try file.save(credential))
        try fm.removeItem(at: folder)
        try fm.createSymbolicLink(at: folder, withDestinationURL: home)
        XCTAssertThrowsError(try file.save(credential))
        XCTAssertThrowsError(try file.clear())
    }
}
