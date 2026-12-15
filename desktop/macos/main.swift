// loveo · macOS 桌面版
// 原生窗口（底下是系统的玻璃，透出桌面；设置里可选透明或磨砂）里放设置台；内置的 Node 服务在后台跑，负责微信收发。
// 关掉窗口不会退出：loveo 留在菜单栏，TA 继续在微信里回消息。要彻底退出用菜单栏或 ⌘Q。
// 想让 TA 一直在线：连上微信后开机自动启动（在后台运行，不弹窗口），连着微信时不让电脑自动睡眠；
// 微信登录失效时发系统通知提醒重新扫码。这些开关在设置台「设置 → 在这台电脑上运行」里。
import Cocoa
import ServiceManagement
import UserNotifications
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, UNUserNotificationCenterDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var clearView: NSView?    // 透明：系统液态玻璃（macOS 26 起）
    private var frostedView: NSView!  // 磨砂：系统毛玻璃
    private var statusItem: NSStatusItem!
    private var statusLine: NSMenuItem?
    private var server: Process?
    private var serverInput: Pipe?
    private var outBuffer = Data()
    private var quitting = false
    private var restarts = 0
    private var serverStartedAt = Date()
    private var awake: NSObjectProtocol?
    private var awakeMode = -1 // 0 不管；1 防止 App Nap；2 再加上不让电脑自动睡眠
    private var wasOnline = false
    private let titlebarHeight: CGFloat = 32

    // MARK: 界面文字
    // 菜单、通知、弹窗的文字由内置服务按设置台选的语言给（NIANNIAN_STATE 里的 text）。
    // 存一份在 UserDefaults，下次启动、服务还没起来时也用上次的语言；第一次用简体中文。
    private static let textKey = "uiText"
    private static let defaultText: [String: Any] = [
        "online": "TA 在线，正在微信里回消息",
        "paused": "已暂停回复",
        "expired": "微信登录失效了，需要重新扫码",
        "connecting": "微信正在连接…",
        "notConnected": "还没连接微信",
        "starting": "正在启动…",
        "restarting": "正在重新启动…",
        "startFailed": "启动失败",
        "stopped": "loveo 的服务停止了",
        "expiredTitle": "微信登录失效了",
        "expiredBody": "TA 暂时回不了消息。点这里打开 loveo，重新扫码就好。",
        "stillRunningTitle": "loveo 还在菜单栏里运行",
        "stillRunningBody": "关掉窗口后，TA 会继续在微信里回你的消息。点菜单栏的 loveo 图标可以重新打开；要彻底退出，选「退出 loveo」。",
        "gotIt": "知道了",
        "open": "打开 loveo",
        "quit": "退出 loveo",
        "about": "关于 loveo",
        "settings": "设置…",
        "hide": "隐藏 loveo",
        "edit": "编辑",
        "undo": "撤销",
        "redo": "重做",
        "cut": "剪切",
        "copy": "拷贝",
        "paste": "粘贴",
        "selectAll": "全选",
        "view": "显示",
        "pages": ["大模型", "聊天记录", "TA", "表情包", "连接微信", "设置"],
        "reload": "重新载入",
        "window": "窗口",
        "minimize": "最小化",
        "close": "关闭窗口",
        "ok": "好",
        "confirm": "确定",
        "cancel": "取消",
        "exitDetail": "退出码 {code}。日志在 {log}",
    ]
    private var text: [String: Any] = {
        if let saved = UserDefaults.standard.dictionary(forKey: AppDelegate.textKey) {
            return AppDelegate.defaultText.merging(saved) { _, new in new }
        }
        return AppDelegate.defaultText
    }()

    private func t(_ key: String) -> String {
        text[key] as? String ?? AppDelegate.defaultText[key] as? String ?? key
    }

    /// 服务换了语言（或第一次告诉我们）：记下来，重建菜单
    private func applyText(_ next: [String: Any]) {
        if NSDictionary(dictionary: next).isEqual(to: UserDefaults.standard.dictionary(forKey: Self.textKey) ?? [:]) { return }
        UserDefaults.standard.set(next, forKey: Self.textKey)
        text = Self.defaultText.merging(next) { _, new in new }
        buildMenu()
        buildStatusMenu()
    }

    // MARK: 生命周期

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .aqua) // 白色主题
        // 开机自动启动时安静地待在菜单栏，不弹窗口
        let ev = NSAppleEventManager.shared().currentAppleEvent
        let atLogin = ev?.eventID == AEEventID(kAEOpenApplication)
            && ev?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
        UNUserNotificationCenter.current().delegate = self
        buildMenu()
        buildWindow(show: !atLogin)
        buildStatusItem()
        startServer()
        if !atLogin { NSApp.activate(ignoringOtherApps: true) }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        quitting = true
        server?.terminate()
    }

    // MARK: 窗口

    private func buildWindow(show: Bool) {
        let frame = NSRect(x: 0, y: 0, width: 1180, height: 780)
        window = NSWindow(contentRect: frame,
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
        window.title = "loveo"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.minSize = NSSize(width: 880, height: 600)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.setFrameAutosaveName("NianNianMain")
        if !window.setFrameUsingName("NianNianMain") { window.center() }

        // 窗口本身不铺底色，底下是系统的玻璃，透出桌面。两种背景都先放好，按设置显示其中一种
        window.isOpaque = false
        window.backgroundColor = .clear
        let root = NSView(frame: frame)
        root.autoresizingMask = [.width, .height]
        window.contentView = root
        addBackdrops(to: root)

        let config = WKWebViewConfiguration()
        if ProcessInfo.processInfo.environment["NIANNIAN_DEBUG"] != nil {
            config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        }
        // 网页放在标题栏下面，标题栏这一条留给系统（拖动窗口、红黄绿按钮）
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: frame.width, height: frame.height - titlebarHeight), configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground") // 网页背景透明，下面的毛玻璃才能透出来
        if #available(macOS 12.0, *) { webView.underPageBackgroundColor = .clear }
        webView.navigationDelegate = self
        webView.uiDelegate = self
        root.addSubview(webView)
        webView.loadHTMLString(Self.page(t("starting"), detail: ""), baseURL: nil)
        if show { window.makeKeyAndOrderFront(nil) }
    }

    private func addBackdrops(to root: NSView) {
        let blur = NSVisualEffectView(frame: root.bounds)
        blur.material = .sidebar
        blur.blendingMode = .behindWindow
        blur.state = .active
        frostedView = blur
        if #available(macOS 26.0, *) {
            // 用带模糊的 .regular：.clear 更透，但后面窗口里的字会和界面的字叠在一起，深色壁纸上黑字也看不见
            let glass = NSGlassEffectView(frame: root.bounds)
            glass.style = .regular
            glass.cornerRadius = 16
            glass.tintColor = NSColor(white: 1, alpha: 0.28)
            clearView = glass
        }
        for view in [blur, clearView].compactMap({ $0 }) {
            view.autoresizingMask = [.width, .height]
            root.addSubview(view)
        }
        setClear(UserDefaults.standard.object(forKey: "clearBackground") as? Bool ?? true)
    }

    /// 设置里选的窗口背景：透明 / 磨砂。记在本地，下次启动、服务还没起来时也是对的。更早的系统没有液态玻璃，两种都用毛玻璃
    private func setClear(_ clear: Bool) {
        UserDefaults.standard.set(clear, forKey: "clearBackground")
        clearView?.isHidden = !clear
        frostedView.isHidden = clear && clearView != nil
    }

    @objc private func showWindow() {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // 关窗口 = 收到菜单栏，TA 继续在微信里回消息
        window.orderOut(nil)
        let key = "closeHintShown"
        if !UserDefaults.standard.bool(forKey: key) {
            UserDefaults.standard.set(true, forKey: key)
            let alert = NSAlert()
            alert.messageText = t("stillRunningTitle")
            alert.informativeText = t("stillRunningBody")
            alert.addButton(withTitle: t("gotIt"))
            alert.runModal()
        }
        return false
    }

    // MARK: 菜单

    private func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: t("about"), action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        let prefs = item(t("settings"), #selector(goPage(_:)), ",")
        prefs.tag = 5
        appMenu.addItem(prefs)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: t("hide"), action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(item(t("quit"), #selector(quitAction), "q"))
        appItem.submenu = appMenu
        main.addItem(appItem)

        // 没有"编辑"菜单的话，网页输入框里 ⌘C / ⌘V 不起作用
        let editItem = NSMenuItem()
        let edit = NSMenu(title: t("edit"))
        edit.addItem(withTitle: t("undo"), action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: t("redo"), action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: t("cut"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: t("copy"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: t("paste"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: t("selectAll"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: t("view"))
        // ⌘1~⌘6 切换页面（和侧栏的顺序一样）
        let names = text["pages"] as? [String] ?? []
        let pages = names.count == 6 ? names : AppDelegate.defaultText["pages"] as! [String]
        for (i, name) in pages.enumerated() {
            let page = item(name, #selector(goPage(_:)), String(i + 1))
            page.tag = i + 1
            viewMenu.addItem(page)
        }
        viewMenu.addItem(.separator())
        viewMenu.addItem(item(t("reload"), #selector(reloadAction), "r"))
        viewItem.submenu = viewMenu
        main.addItem(viewItem)

        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: t("window"))
        winMenu.addItem(withTitle: t("minimize"), action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: t("close"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = winMenu
        main.addItem(winItem)

        NSApp.mainMenu = main
        NSApp.windowsMenu = winMenu
    }

    private func buildStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            button.image = Self.menuBarIcon()
            button.toolTip = "loveo"
        }
        buildStatusMenu()
    }

    private func buildStatusMenu() {
        let menu = NSMenu()
        let line = NSMenuItem(title: statusLine?.title ?? t("starting"), action: nil, keyEquivalent: "")
        line.isEnabled = false
        statusLine = line
        menu.addItem(line)
        menu.addItem(.separator())
        menu.addItem(item(t("open"), #selector(showWindow), ""))
        menu.addItem(.separator())
        menu.addItem(item(t("quit"), #selector(quitAction), ""))
        statusItem.menu = menu
    }

    private func item(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
        i.target = self
        return i
    }

    @objc private func quitAction() {
        quitting = true
        NSApp.terminate(nil)
    }

    @objc private func reloadAction() {
        webView.reload()
    }

    @objc private func goPage(_ sender: NSMenuItem) {
        showWindow()
        webView.evaluateJavaScript("typeof go === 'function' && go(VIEWS[\(sender.tag - 1)].id)", completionHandler: nil)
    }

    // MARK: 内置服务

    /// 预览版（build.sh 的 PREVIEW=1）：单独的数据目录 + 离线演示，不碰正式版的数据，也不登记开机自启
    private static let preview = Bundle.main.object(forInfoDictionaryKey: "LoveoPreview") as? Bool ?? false

    private static func serverArgs(_ script: String) -> [String] {
        guard preview else { return [script, "--desktop", "mac"] }
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/loveo-preview")
        return [script, "--desktop", "mac", "--demo", "--home", home.path]
    }

    private static func logURL() -> URL {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(preview ? "loveo-preview.log" : "loveo.log")
    }

    private func startServer() {
        guard let res = Bundle.main.resourceURL else { return }
        let appDir = res.appendingPathComponent("app")
        let script = appDir.appendingPathComponent("bin/niannian.js")
        let bundledNode = res.appendingPathComponent("node")
        let p = Process()
        if FileManager.default.isExecutableFile(atPath: bundledNode.path) {
            p.executableURL = bundledNode
            p.arguments = Self.serverArgs(script.path)
        } else {
            // 开发时没有内置 node：用系统里的
            p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            p.arguments = ["node"] + Self.serverArgs(script.path)
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = [env["PATH"] ?? "", "/opt/homebrew/bin", "/usr/local/bin"].joined(separator: ":")
            p.environment = env
        }
        p.currentDirectoryURL = appDir
        serverStartedAt = Date()

        let log = Self.logURL()
        FileManager.default.createFile(atPath: log.path, contents: nil)
        p.standardError = FileHandle(forWritingAtPath: log.path)
        let out = Pipe()
        p.standardOutput = out
        let input = Pipe() // 我们一退出，这根管子就断了，服务也跟着退出
        p.standardInput = input
        serverInput = input
        out.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            DispatchQueue.main.async { self?.consume(data) }
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.serverExited(status: proc.terminationStatus) }
        }
        do {
            try p.run()
            server = p
        } catch {
            webView.loadHTMLString(Self.page(t("startFailed"), detail: error.localizedDescription), baseURL: nil)
        }
    }

    private func consume(_ data: Data) {
        outBuffer.append(data)
        while let nl = outBuffer.firstIndex(of: 0x0A) {
            let line = String(decoding: outBuffer[outBuffer.startIndex..<nl], as: UTF8.self)
            outBuffer.removeSubrange(outBuffer.startIndex...nl)
            if line.hasPrefix("NIANNIAN_STATE "),
               let json = String(line.dropFirst("NIANNIAN_STATE ".count)).data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: json) as? [String: Any] {
                applyState(obj)
                continue
            }
            guard line.hasPrefix("NIANNIAN_READY "),
                  let json = String(line.dropFirst("NIANNIAN_READY ".count)).data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: json) as? [String: Any],
                  let raw = obj["url"] as? String,
                  var comps = URLComponents(string: raw) else { continue }
            comps.queryItems = [URLQueryItem(name: "desktop", value: "mac")]
            if let url = comps.url { webView.load(URLRequest(url: url)) }
        }
    }

    private func serverExited(status: Int32) {
        server = nil
        setAwake(online: false, preventSleep: false)
        if quitting { return }
        // 一直开着的程序：跑了一阵才退出的，重新计数；连续很快退出才放弃
        if Date().timeIntervalSince(serverStartedAt) > 60 { restarts = 0 }
        if restarts < 5 {
            restarts += 1
            webView.loadHTMLString(Self.page(t("restarting"), detail: ""), baseURL: nil)
            DispatchQueue.main.asyncAfter(deadline: .now() + Double(min(30, 1 << restarts))) { self.startServer() }
            return
        }
        webView.loadHTMLString(Self.page(t("stopped"), detail: t("exitDetail")
            .replacingOccurrences(of: "{code}", with: String(status))
            .replacingOccurrences(of: "{log}", with: Self.logURL().path)), baseURL: nil)
        showWindow()
    }

    // MARK: 一直在线：菜单栏状态、开机自启、防睡眠、掉线提醒

    private func applyState(_ s: [String: Any]) {
        let online = s["online"] as? Bool ?? false
        let loggedIn = s["loggedIn"] as? Bool ?? false
        let expired = s["expired"] as? Bool ?? false
        let paused = s["paused"] as? Bool ?? false
        if let next = s["text"] as? [String: Any] { applyText(next) }
        if let clear = s["clear"] as? Bool { setClear(clear) }
        let line = online ? t("online")
            : paused ? t("paused")
            : expired ? t("expired")
            : loggedIn ? t("connecting")
            : t("notConnected")
        statusLine?.title = line
        statusItem.button?.toolTip = "loveo · \(line)"
        statusItem.button?.appearsDisabled = !online
        setAwake(online: online || paused, preventSleep: online && (s["keepAwake"] as? Bool ?? true))
        // 开机自启：连上过微信才登记（还没用起来就不往"登录项"里塞东西）；关掉开关就移除
        let autoStart = s["autoStart"] as? Bool ?? true
        if !autoStart { setLoginItem(false) } else if loggedIn || online { setLoginItem(true) }
        if expired && wasOnline {
            notify(t("expiredTitle"), t("expiredBody"))
        }
        wasOnline = online
    }

    /// 防止 App Nap（后台被系统降速）；需要时再加上"不让电脑自动睡眠"。屏幕照常熄灭。
    private func setAwake(online: Bool, preventSleep: Bool) {
        let mode = !online ? 0 : preventSleep ? 2 : 1
        if mode == awakeMode { return }
        awakeMode = mode
        if let a = awake { ProcessInfo.processInfo.endActivity(a); awake = nil }
        if mode == 0 { return }
        let options: ProcessInfo.ActivityOptions = mode == 2 ? .userInitiated : .userInitiatedAllowingIdleSystemSleep
        awake = ProcessInfo.processInfo.beginActivity(options: options, reason: "loveo: replying on WeChat")
    }

    private func setLoginItem(_ on: Bool) {
        if Self.preview { return }
        guard #available(macOS 13.0, *) else { return }
        let svc = SMAppService.mainApp
        do {
            if on && svc.status != .enabled { try svc.register() }
            if !on && svc.status == .enabled { try svc.unregister() }
        } catch {
            NSLog("loveo: failed to set launch at login: \(error.localizedDescription)")
        }
    }

    private func notify(_ title: String, _ body: String) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
            guard granted else { return }
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.sound = .default
            center.add(UNNotificationRequest(identifier: "niannian-wechat", content: content, trigger: nil))
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        DispatchQueue.main.async {
            self.showWindow()
            self.webView.evaluateJavaScript("typeof go === 'function' && go('s4')", completionHandler: nil)
        }
        completionHandler()
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    // MARK: 网页里的弹窗、选文件、外链

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, let scheme = url.scheme, scheme.hasPrefix("http"),
           let host = url.host, !["127.0.0.1", "localhost", "::1"].contains(host) {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: t("ok"))
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: t("confirm"))
        alert.addButton(withTitle: t("cancel"))
        alert.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { r in completionHandler(r == .OK ? panel.urls : nil) }
    }

    // MARK: 启动页

    /// 菜单栏图标：和 App 图标同一张图（Resources 里的 MenuBarIcon.png / @2x，由 desktop/make-icons.sh 生成），彩色显示。
    /// 万一没打进包里，就退回系统的 ∞ 符号。
    private static func menuBarIcon() -> NSImage {
        if let img = NSImage(named: "MenuBarIcon") {
            img.size = NSSize(width: 18, height: 18)
            img.isTemplate = false
            img.accessibilityDescription = "loveo"
            return img
        }
        let img = NSImage(systemSymbolName: "infinity.circle", accessibilityDescription: "loveo") ?? NSImage(size: NSSize(width: 18, height: 18))
        img.isTemplate = true
        return img
    }

    private static func page(_ title: String, detail: String) -> String {
        let esc = { (s: String) in s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;") }
        return """
        <!doctype html><meta charset="utf-8"><style>
        html,body{height:100%;margin:0;background:transparent;font:15px -apple-system,"PingFang SC",sans-serif;color:#1d1d1f;-webkit-user-select:none}
        body{display:grid;place-items:center;text-align:center}
        b{display:block;font-size:17px;margin-bottom:6px} small{color:rgba(0,0,0,.5)}
        .s{width:20px;height:20px;margin:0 auto 14px;border-radius:50%;border:2.2px solid rgba(0,0,0,.1);border-top-color:#1d1d1f;animation:r .8s linear infinite}
        @keyframes r{to{transform:rotate(360deg)}}
        </style><div>\(detail.isEmpty ? "<div class=s></div>" : "")<b>\(esc(title))</b><small>\(esc(detail))</small></div>
        """
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
