import Foundation

public enum BrokerIssue: Equatable {
    case localAuthorization, pluginBindingChanged, pluginInstall, missingCLI, hookTrust, upgradeCLI, sessionInUse, rejected
    public var message: String {
        switch self {
        case .localAuthorization: return "本机连接凭据已变化。请确认 Weacon 服务正在运行，然后重新检查连接。"
        case .pluginBindingChanged: return "Weacon 插件仍关联旧的设备绑定。请点击底部插件状态，自动更新后再打开终端。"
        case .pluginInstall: return "Weacon 插件需要更新或修复。请点击底部插件状态重试。"
        case .missingCLI: return "找不到所选的命令行工具。请确认已安装 Codex 或 Claude Code，并检查本机服务的 PATH。"
        case .hookTrust: return "Weacon 插件验证未通过，请点击底部插件状态重试。"
        case .upgradeCLI: return "当前版本不支持独立终端。请更新 Node.js 和所选的命令行工具后重试。"
        case .sessionInUse: return "原生会话可能仍在使用中。请返回原终端，或退出原会话后再试。"
        case .rejected: return "本机服务未能完成终端启动检查。请在开发机页检查设备与插件状态。"
        }
    }
    public static func response(status: Int, data: Data) -> BrokerIssue {
        if status == 401 { return .localAuthorization }
        guard data.count <= 1024 * 1024,
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let error = object["error"] as? String, error.utf8.count <= 4096 else { return .rejected }
        // 只将已知诊断映射成固定提示；不向 JS 透传路径、ticket、token 或完整错误正文。
        // Older Agents return plugin doctor messages as plain English text.
        let diagnostic = error.lowercased()
        if diagnostic.hasPrefix("device binding changed") { return .pluginBindingChanged }
        if diagnostic.contains("plugin install") || diagnostic.contains("weacon mcp definition") { return .pluginInstall }
        if diagnostic.contains("hook") || diagnostic.contains("plugin") || diagnostic.contains("provider home") { return .hookTrust }
        if error.contains("请返回原终端") || error.contains("无法确认 Codex 服务已释放") { return .sessionInUse }
        if error.contains("本机未找到") && (error.contains("codex") || error.contains("claude")) { return .missingCLI }
        if error.contains("Node.js 22.15") || error.contains("不支持桌面独立进程") { return .upgradeCLI }
        return .rejected
    }
}

public enum RequestAuthority { case platform, broker }
