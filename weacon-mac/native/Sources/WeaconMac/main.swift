#if os(macOS)
import AppKit
import WeaconCore

@MainActor final class WeaconApplication: NSObject, NSApplicationDelegate {
    private var workspace: WeaconWindow?
    private var terminating = false
    private var pendingCallback: URL?
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(openURL(_:reply:)),
                                                    forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApplication.shared.setActivationPolicy(.regular)
        let menu = NSMenu()
        let root = NSMenuItem()
        let app = NSMenu(title: "Weacon")
        let logout = NSMenuItem(title: "退出登录…", action: #selector(logout), keyEquivalent: "")
        logout.target = self
        app.addItem(logout)
        app.addItem(.separator())
        app.addItem(NSMenuItem(title: "退出 Weacon", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        root.submenu = app; menu.addItem(root)
        let editRoot = NSMenuItem()
        let edit = NSMenu(title: "编辑")
        for (title, selector, key) in [("复制", #selector(NSText.copy(_:)), "c"),
                                        ("粘贴", #selector(NSText.paste(_:)), "v"),
                                        ("全选", #selector(NSText.selectAll(_:)), "a")] {
            edit.addItem(NSMenuItem(title: title, action: selector, keyEquivalent: key))
        }
        editRoot.submenu = edit; menu.addItem(editRoot)
        NSApplication.shared.mainMenu = menu
        do {
            guard let base = Bundle.main.object(forInfoDictionaryKey: "WeaconURL") as? String else {
                throw WeaconError.invalid("Info.plist 缺少 WeaconURL")
            }
            let policy = try PlatformPolicy(base: base,
                cookieName: Bundle.main.object(forInfoDictionaryKey: "WeaconCookieName") as? String ?? "weacon_session")
            workspace = try WeaconWindow(policy: policy)
            if let pendingCallback { workspace?.callback(pendingCallback); self.pendingCallback = nil }
            NSApplication.shared.activate(ignoringOtherApps: true)
        } catch {
            let alert = NSAlert()
            alert.messageText = "Weacon 无法启动"
            alert.informativeText = "应用配置或包内资源不完整，请重新安装正确的 Weacon Mac 包。"
            alert.runModal()
            NSApplication.shared.terminate(nil)
        }
    }
    @objc private func openURL(_ event: NSAppleEventDescriptor, reply: NSAppleEventDescriptor) {
        guard let value = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue,
              value.utf8.count < 2048, let url = URL(string: value) else { return }
        if let workspace { workspace.callback(url) } else { pendingCallback = url }
    }
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls { workspace?.callback(url) }
    }
    @objc private func logout() {
        let alert = NSAlert()
        alert.messageText = "退出当前账号？"
        alert.informativeText = "本 App 的原生终端将结束，之后通过系统浏览器重新登录。"
        alert.addButton(withTitle: "退出登录")
        alert.addButton(withTitle: "取消")
        if alert.runModal() == .alertFirstButtonReturn { workspace?.logout() }
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if terminating { return .terminateNow }
        terminating = true
        Task { @MainActor in
            await workspace?.shutdown()
            NSAppleEventManager.shared().removeEventHandler(forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = WeaconApplication()
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
}
#else
import Foundation
// Linux 仅用于 WeaconCore 的构建与测试，不能启动 macOS 客户端。
fputs("WeaconMac 需要 macOS 14 或更新版本。\n", stderr)
exit(1)
#endif
