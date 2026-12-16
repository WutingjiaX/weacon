import Foundation

/// 仅标准系统安装树允许 admin 组写；实际文件、Bundle 内目录和私有连接目录仍严格保护。
public enum FileTrustPolicy {
    public static func parent(path: String, ownerTrusted: Bool, permissions: UInt16,
                              adminGroup: Bool, rootOwned: Bool) -> Bool {
        guard ownerTrusted else { return false }
        if permissions & 0o022 == 0 { return true }
        if rootOwned && permissions & 0o1000 != 0 { return true }
        guard permissions & 0o002 == 0, adminGroup else { return false }
        let components = path.split(separator: "/")
        guard !components.contains(where: { $0.hasSuffix(".app") }) else { return false }
        return ["/Applications", "/opt", "/usr", "/usr/local", "/opt/homebrew"].contains(path)
            || path.hasPrefix("/opt/homebrew/") || path.hasPrefix("/usr/local/")
    }
}
