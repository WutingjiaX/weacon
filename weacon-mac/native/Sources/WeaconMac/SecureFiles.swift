#if os(macOS)
import Foundation
import Darwin
import WeaconCore

struct SecureFiles {
    static func privateData(_ url: URL, limit: Int = 32768, requirePrivate: Bool = true) throws -> Data {
        let descriptor = open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard descriptor >= 0 else { throw WeaconError.invalid("无法读取本机私有连接信息") }
        defer { close(descriptor) }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_uid == getuid(),
              info.st_mode & S_IFMT == S_IFREG, info.st_mode & (requirePrivate ? 0o077 : 0o022) == 0,
              info.st_size > 0, info.st_size <= limit else { throw WeaconError.invalid("本机连接文件权限或大小无效") }
        var buffer = [UInt8](repeating: 0, count: limit + 1)
        var total = 0
        while total <= limit {
            let count = buffer.withUnsafeMutableBytes { read(descriptor, $0.baseAddress!.advanced(by: total), limit + 1 - total) }
            if count == 0 { break }
            if count < 0 { if errno == EINTR { continue }; throw WeaconError.invalid("读取本机连接信息失败") }
            total += count
        }
        guard total <= limit else { throw WeaconError.invalid("本机连接信息超过大小限制") }
        return Data(buffer.prefix(total))
    }
    static func file(_ url: URL, executable: Bool = false) throws -> URL {
        let real = url.resolvingSymlinksInPath().standardizedFileURL
        var info = stat()
        guard stat(real.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == getuid() || info.st_uid == 0, info.st_mode & 0o022 == 0,
              !executable || access(real.path, X_OK) == 0 else { throw WeaconError.invalid("本机程序文件缺失或权限不安全") }
        try safeParents(real.deletingLastPathComponent())
        return real
    }
    static func safeParents(_ directory: URL) throws {
        var parent = directory
        while parent.path != "/" {
            var info = stat()
            guard lstat(parent.path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
                  FileTrustPolicy.parent(path: parent.path,
                    ownerTrusted: info.st_uid == getuid() || info.st_uid == 0,
                    permissions: UInt16(info.st_mode & 0o7777),
                    adminGroup: info.st_gid == getgrnam("admin")?.pointee.gr_gid,
                    rootOwned: info.st_uid == 0) else {
                throw WeaconError.invalid("本机程序的父目录可被其他用户修改")
            }
            parent.deleteLastPathComponent()
        }
    }
    static func directory(_ path: String) throws -> URL {
        let url = URL(fileURLWithPath: path)
        let real = url.resolvingSymlinksInPath().standardizedFileURL
        var info = stat()
        guard real.path == path, stat(path, &info) == 0, info.st_mode & S_IFMT == S_IFDIR,
              info.st_uid == getuid(), info.st_mode & 0o022 == 0 else {
            throw WeaconError.invalid("Task 工作目录不存在、不是本人目录或发生变化")
        }
        return real
    }
    static func resource(_ relative: String, executable: Bool = false) throws -> URL {
        guard let root = Bundle.main.resourceURL else { throw WeaconError.invalid("应用缺少 Bundle 资源") }
        let resolved = try file(root.appendingPathComponent(relative), executable: executable)
        guard resolved.path.hasPrefix(root.resolvingSymlinksInPath().path + "/") else {
            throw WeaconError.invalid("应用资源越出 Bundle")
        }
        return resolved
    }
}
#endif
