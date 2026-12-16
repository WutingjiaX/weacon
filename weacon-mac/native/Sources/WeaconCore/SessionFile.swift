import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif
#if canImport(CryptoKit)
import CryptoKit
#endif

/// No Keychain migration. Only the platform session and its original deadline are persisted.
public struct SessionFile {
    private struct Entry: Codable {
        let platform: String
        let cookieName: String
        let credential: SessionCredential
    }

    private let root: URL
    private let policy: PlatformPolicy
    private let filename: String
    private let unsafe = WeaconError.invalid("无法安全访问 ~/.weacon/mac-sessions，请检查文件归属和权限。")

    #if canImport(CryptoKit)
    public init(policy: PlatformPolicy, home: URL = FileManager.default.homeDirectoryForCurrentUser) {
        let scope = Data((policy.base.absoluteString + "\0" + policy.cookieName).utf8)
        let digest = SHA256.hash(data: scope).map { String(format: "%02x", $0) }.joined()
        self.init(policy: policy, home: home, digest: digest)
    }
    #endif

    init(policy: PlatformPolicy, home: URL, digest: String) {
        precondition(Identifiers.fingerprint(digest))
        self.policy = policy
        root = home.appendingPathComponent(".weacon", isDirectory: true)
        filename = digest + ".json"
    }

    // Anchor all file operations to the verified private directory descriptor.
    private func directory(create: Bool) throws -> Int32? {
        if create && mkdir(root.path, 0o700) != 0 && errno != EEXIST { throw unsafe }
        let flags = O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC
        let parent = open(root.path, flags)
        if parent < 0 && !create && errno == ENOENT { return nil }
        guard parent >= 0 else { throw unsafe }
        defer { close(parent) }
        var info = stat()
        guard fstat(parent, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o022 == 0 else { throw unsafe }
        if create && mkdirat(parent, "mac-sessions", 0o700) != 0 && errno != EEXIST { throw unsafe }
        let fd = openat(parent, "mac-sessions", flags)
        if fd < 0 && !create && errno == ENOENT { return nil }
        guard fd >= 0 else { throw unsafe }
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o077 == 0 else {
            close(fd)
            throw unsafe
        }
        return fd
    }

    public func load() throws -> SessionCredential? {
        guard let dir = try directory(create: false) else { return nil }
        defer { close(dir) }
        let fd = openat(dir, filename, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        if fd < 0 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw unsafe }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(), info.st_nlink == 1,
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & 0o077 == 0, info.st_size <= 32768 else { throw unsafe }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        let data = try handle.read(upToCount: 32769) ?? Data()
        guard let entry = try? JSONDecoder().decode(Entry.self, from: data),
              entry.platform == policy.base.absoluteString, entry.cookieName == policy.cookieName,
              (try? entry.credential.header(policy: policy)) != nil else {
            // Do not delete a newer session another instance has already saved.
            var current = stat()
            if fstatat(dir, filename, &current, AT_SYMLINK_NOFOLLOW) == 0,
               current.st_ino == info.st_ino, current.st_dev == info.st_dev {
                try remove(in: dir)
            }
            return nil
        }
        return entry.credential
    }

    public func save(_ credential: SessionCredential) throws {
        _ = try credential.header(policy: policy)
        let data = try JSONEncoder().encode(Entry(platform: policy.base.absoluteString,
                                                   cookieName: policy.cookieName, credential: credential))
        guard data.count <= 32768, let dir = try directory(create: true) else { throw unsafe }
        defer { close(dir) }
        let temporary = "." + UUID().uuidString + ".tmp"
        let fd = openat(dir, temporary, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else { throw unsafe }
        defer { close(fd); unlinkat(dir, temporary, 0) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
        try handle.write(contentsOf: data)
        guard fsync(fd) == 0, renameat(dir, temporary, dir, filename) == 0 else { throw unsafe }
    }

    private func remove(in dir: Int32) throws {
        if unlinkat(dir, filename, 0) != 0 && errno != ENOENT { throw unsafe }
    }

    public func clear() throws {
        guard let dir = try directory(create: false) else { return }
        defer { close(dir) }
        try remove(in: dir)
    }
}
