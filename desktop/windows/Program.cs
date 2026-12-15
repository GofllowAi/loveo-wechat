// loveo · Windows 桌面版
// 原生窗口（Windows 11 上底下是系统的玻璃，透出桌面；设置里可选透明或磨砂）里放设置台；内置的 Node 服务在后台跑，负责微信收发。
// 关掉窗口不会退出：loveo 留在任务栏右下角的托盘里，TA 继续在微信里回消息。
// 想让 TA 一直在线：连上微信后开机自动启动（在后台运行，不弹窗口），连着微信时不让电脑自动睡眠；
// 微信登录失效时在托盘弹提醒。这些开关在设置台「设置 → 在这台电脑上运行」里。
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace NianNian;

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        // 只允许开一个：两个 loveo 同时连同一个微信会抢消息
        using var mutex = new Mutex(true, "NianNian.Desktop.SingleInstance", out bool first);
        if (!first)
        {
            MessageBox.Show(UiText.Get("alreadyRunning"), "loveo", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm(args.Contains("--background")));
    }
}

/// 托盘、提醒、启动页的文字由内置服务按设置台选的语言给（NIANNIAN_STATE 里的 text）。
/// 存一份在本地，下次启动、服务还没起来时也用上次的语言；第一次用简体中文。
static class UiText
{
    static readonly string FilePath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "loveo", "ui-text.json");
    static readonly Dictionary<string, string> Defaults = new()
    {
        ["online"] = "TA 在线，正在微信里回消息",
        ["paused"] = "已暂停回复",
        ["expired"] = "微信登录失效了，需要重新扫码",
        ["connecting"] = "微信正在连接…",
        ["notConnected"] = "还没连接微信",
        ["starting"] = "正在启动…",
        ["restarting"] = "正在重新启动…",
        ["startFailed"] = "启动失败",
        ["stopped"] = "loveo 的服务停止了",
        ["expiredTitle"] = "微信登录失效了",
        ["expiredBody"] = "TA 暂时回不了消息。点这里打开 loveo，重新扫码就好。",
        ["stillRunningTitleWin"] = "loveo 还在右下角托盘里运行",
        ["stillRunningBodyWin"] = "关掉窗口后，TA 会继续在微信里回你的消息。点托盘里的 loveo 图标可以重新打开；要彻底退出，右键图标选「退出 loveo」。",
        ["open"] = "打开 loveo",
        ["quit"] = "退出 loveo",
        ["exitDetail"] = "退出码 {code}。日志在 {log}",
        ["alreadyRunning"] = "loveo 已经在运行了，请在任务栏右下角的托盘里找到它。",
    };
    // 静态字段按书写顺序初始化：saved 要写在 current 前面，不然 Load() 填好的值会被冲掉
    static string saved = "";
    static Dictionary<string, string> current = Load();

    static Dictionary<string, string> Load()
    {
        var d = new Dictionary<string, string>(Defaults);
        try
        {
            saved = File.ReadAllText(FilePath);
            foreach (var (k, v) in Parse(saved)) d[k] = v;
        }
        catch { }
        return d;
    }

    static IEnumerable<(string, string)> Parse(string json)
    {
        using var doc = JsonDocument.Parse(json);
        var list = new List<(string, string)>();
        foreach (var p in doc.RootElement.EnumerateObject())
            if (p.Value.ValueKind == JsonValueKind.String) list.Add((p.Name, p.Value.GetString() ?? ""));
        return list;
    }

    public static string Get(string key) => current.TryGetValue(key, out var v) ? v : key;

    /// 服务给了新文字：记下来。返回 true 表示和上次不一样（要刷新菜单）。
    public static bool Update(JsonElement text)
    {
        var json = text.GetRawText();
        if (json == saved) return false;
        saved = json;
        var d = new Dictionary<string, string>(Defaults);
        foreach (var (k, v) in Parse(json)) d[k] = v;
        current = d;
        try { Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!); File.WriteAllText(FilePath, json); } catch { }
        return true;
    }
}

sealed class MainForm : Form
{
    readonly WebView2 web = new() { Dock = DockStyle.Fill };
    readonly NotifyIcon tray = new();
    readonly ToolStripMenuItem statusLine = new(UiText.Get("starting")) { Enabled = false };
    readonly ToolStripMenuItem openItem = new(UiText.Get("open"));
    readonly ToolStripMenuItem quitItem = new(UiText.Get("quit"));
    readonly bool startHidden;
    DateTime serverStartedAt = DateTime.Now;
    int awakeMode = -1;
    bool wasOnline;
    readonly string dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "loveo");
    Process? server;
    bool quitting;
    int restarts;
    readonly bool glass; // 系统能给窗口铺玻璃
    bool clear;          // 设置里选的窗口背景：透明（亚克力）/ 磨砂（Mica）

    public MainForm(bool background)
    {
        startHidden = background;
        // 开机自动启动时安静地待在托盘里，不弹窗口
        if (startHidden) { Opacity = 0; ShowInTaskbar = false; }
        Text = "loveo";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Size = new Size(1180, 780);
        MinimumSize = new Size(880, 600);
        StartPosition = FormStartPosition.CenterScreen;
        Directory.CreateDirectory(dataDir);
        // Windows 11 22H2（22621）起能给窗口铺系统的玻璃；更早的系统用浅灰色实底
        glass = Environment.OSVersion.Version.Build >= 22621;
        clear = glass && !File.Exists(FrostedMark);
        BackColor = glass ? Color.Black : Color.FromArgb(243, 243, 245);
        Controls.Add(web);
        BuildTray();
        Load += async (_, _) =>
        {
            await InitWeb();
            StartServer();
        };
        FormClosing += OnClosing;
        Shown += (_, _) =>
        {
            if (!startHidden) return;
            Hide();
            Opacity = 1;
            ShowInTaskbar = true;
        };
    }

    // ---------- 系统毛玻璃 ----------
    [StructLayout(LayoutKind.Sequential)]
    struct MARGINS { public int Left, Right, Top, Bottom; }
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
    [DllImport("dwmapi.dll")] static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd, ref MARGINS margins);

    // 窗口句柄重建后（比如开机自启时先藏着、再放回任务栏）这些设置会丢，所以每次都重新铺
    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        if (glass) ApplyBackdrop();
    }

    void ApplyBackdrop()
    {
        int light = 0; // 白色主题
        DwmSetWindowAttribute(Handle, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, ref light, sizeof(int));
        var margins = new MARGINS { Left = -1, Right = -1, Top = -1, Bottom = -1 };
        DwmExtendFrameIntoClientArea(Handle, ref margins);
        // 透明用 3 = DWMSBT_TRANSIENTWINDOW（亚克力）：透出窗口后面的画面；磨砂用 2 = DWMSBT_MAINWINDOW（Mica）：只取一点壁纸的颜色
        int backdrop = clear ? 3 : 2;
        DwmSetWindowAttribute(Handle, 38 /* DWMWA_SYSTEMBACKDROP_TYPE */, ref backdrop, sizeof(int));
    }

    // 设置里换了窗口背景。选了磨砂就在本地留个记号，下次启动、服务还没起来时也是对的
    string FrostedMark => Path.Combine(dataDir, "frosted-background");
    void SetClear(bool on)
    {
        if (!glass || on == clear) return;
        clear = on;
        try { if (on) File.Delete(FrostedMark); else File.WriteAllText(FrostedMark, ""); } catch { }
        ApplyBackdrop();
    }

    // 点到别的窗口时，系统会把亚克力换成实色。告诉它窗口一直是激活状态，背景就一直透明（和 Mac 版一样）
    protected override void WndProc(ref Message m)
    {
        const int WM_NCACTIVATE = 0x0086;
        if (clear && m.Msg == WM_NCACTIVATE) m.WParam = (IntPtr)1;
        base.WndProc(ref m);
    }

    // ---------- 网页 ----------
    async Task InitWeb()
    {
        var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(dataDir, "WebView2"));
        await web.EnsureCoreWebView2Async(env);
        if (glass) web.DefaultBackgroundColor = Color.Transparent; // 网页背景透明，透出底下的玻璃
        var settings = web.CoreWebView2.Settings;
        settings.AreDevToolsEnabled = Environment.GetEnvironmentVariable("NIANNIAN_DEBUG") != null;
        settings.IsStatusBarEnabled = false;
        settings.AreDefaultContextMenusEnabled = true;
        // 外部链接用系统浏览器打开
        web.CoreWebView2.NewWindowRequested += (_, e) => { e.Handled = true; OpenExternal(e.Uri); };
        web.CoreWebView2.NavigationStarting += (_, e) =>
        {
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var u) && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "127.0.0.1" && u.Host != "localhost")
            {
                e.Cancel = true;
                OpenExternal(e.Uri);
            }
        };
        web.NavigateToString(Page(UiText.Get("starting"), ""));
    }

    static void OpenExternal(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    // ---------- 内置服务 ----------
    string LogPath => Path.Combine(dataDir, "loveo.log");

    void StartServer()
    {
        // 日志一直往后追加：超过 2 MB 就把旧的挪成 loveo.log.old（只留一份），免得越积越大
        try
        {
            var info = new FileInfo(LogPath);
            if (info.Exists && info.Length > 2 * 1024 * 1024) File.Move(LogPath, LogPath + ".old", true);
        }
        catch { }
        var baseDir = AppContext.BaseDirectory;
        var node = Path.Combine(baseDir, "node.exe");
        var appDir = Path.Combine(baseDir, "app");
        var script = Path.Combine(appDir, "bin", "niannian.js");
        var psi = new ProcessStartInfo(File.Exists(node) ? node : "node", $"\"{script}\" --desktop win")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true, // 我们一退出，这根管子就断了，服务也跟着退出
            WorkingDirectory = appDir,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        var p = new Process { StartInfo = psi, EnableRaisingEvents = true };
        p.OutputDataReceived += (_, e) =>
        {
            const string prefix = "NIANNIAN_READY ";
            const string statePrefix = "NIANNIAN_STATE ";
            if (e.Data != null && e.Data.StartsWith(statePrefix))
            {
                try
                {
                    using var doc = JsonDocument.Parse(e.Data[statePrefix.Length..]);
                    var r = doc.RootElement;
                    var changed = r.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.Object && UiText.Update(t);
                    var st = new DesktopState(
                        Flag(r, "online", false), Flag(r, "loggedIn", false), Flag(r, "expired", false), Flag(r, "paused", false),
                        Flag(r, "autoStart", true), Flag(r, "keepAwake", true), Flag(r, "clear", true),
                        r.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String ? n.GetString() ?? "" : "");
                    BeginInvoke(() => { if (changed) ApplyText(); ApplyState(st); });
                }
                catch { }
                return;
            }
            if (e.Data == null || !e.Data.StartsWith(prefix)) return;
            try
            {
                using var doc = JsonDocument.Parse(e.Data[prefix.Length..]);
                var url = doc.RootElement.GetProperty("url").GetString() + (glass ? "?desktop=win" : "");
                BeginInvoke(() => web.CoreWebView2.Navigate(url));
            }
            catch { }
        };
        p.ErrorDataReceived += (_, e) =>
        {
            if (e.Data == null) return;
            try { File.AppendAllText(LogPath, e.Data + Environment.NewLine); } catch { }
        };
        p.Exited += (_, _) => BeginInvoke(ServerExited);
        serverStartedAt = DateTime.Now;
        try
        {
            p.Start();
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            server = p;
        }
        catch (Exception ex)
        {
            web.NavigateToString(Page(UiText.Get("startFailed"), ex.Message));
        }
    }

    // 退出时先断开输入，让服务自己收尾（等手上的回复写完、告诉微信下线）；3 秒还没退再强制结束
    void StopServer()
    {
        var p = server;
        if (p == null) return;
        try
        {
            if (p.HasExited) return;
            p.StandardInput.Close();
            if (!p.WaitForExit(3000)) p.Kill(true);
        }
        catch
        {
            try { p.Kill(true); } catch { }
        }
    }

    void ServerExited()
    {
        var code = 0;
        try { code = server?.ExitCode ?? 0; } catch { }
        server = null;
        SetAwake(false, false);
        if (quitting) return;
        // 一直开着的程序：跑了一阵才退出的，重新计数；连续很快退出才放弃
        if ((DateTime.Now - serverStartedAt).TotalSeconds > 60) restarts = 0;
        if (restarts < 5)
        {
            restarts++;
            web.NavigateToString(Page(UiText.Get("restarting"), ""));
            Task.Delay(Math.Min(30, 1 << restarts) * 1000).ContinueWith(_ => BeginInvoke(StartServer));
            return;
        }
        web.NavigateToString(Page(UiText.Get("stopped"), UiText.Get("exitDetail").Replace("{code}", code.ToString()).Replace("{log}", LogPath)));
        ShowMain();
    }

    // ---------- 托盘 ----------
    void BuildTray()
    {
        tray.Icon = Icon;
        tray.Text = "loveo";
        tray.Visible = true;
        var menu = new ContextMenuStrip();
        menu.Items.Add(statusLine);
        menu.Items.Add(new ToolStripSeparator());
        openItem.Click += (_, _) => ShowMain();
        quitItem.Click += (_, _) => Quit();
        menu.Items.Add(openItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(quitItem);
        tray.ContextMenuStrip = menu;
        tray.DoubleClick += (_, _) => ShowMain();
        tray.BalloonTipClicked += (_, _) =>
        {
            ShowMain();
            _ = web.CoreWebView2?.ExecuteScriptAsync("typeof go === 'function' && go('s4')");
        };
    }

    // ---------- 一直在线：托盘状态、开机自启、防睡眠、掉线提醒 ----------
    /// 换了语言：托盘菜单跟着换
    void ApplyText()
    {
        openItem.Text = UiText.Get("open");
        quitItem.Text = UiText.Get("quit");
    }

    record DesktopState(bool Online, bool LoggedIn, bool Expired, bool Paused, bool AutoStart, bool KeepAwake, bool Clear, string Name);

    static bool Flag(JsonElement r, string key, bool fallback) =>
        r.TryGetProperty(key, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False) ? v.GetBoolean() : fallback;

    void ApplyState(DesktopState s)
    {
        SetClear(s.Clear);
        // 名字已经由服务填进文字里了
        var text = UiText.Get(s.Online ? "online"
            : s.Paused ? "paused"
            : s.Expired ? "expired"
            : s.LoggedIn ? "connecting"
            : "notConnected");
        statusLine.Text = text;
        var tip = $"loveo · {text}";
        tray.Text = tip.Length > 63 ? tip[..63] : tip;
        SetAwake(s.Online || s.Paused, s.Online && s.KeepAwake);
        // 开机自启：连上过微信才登记；关掉开关就移除
        if (!s.AutoStart) SetAutoStart(false);
        else if (s.LoggedIn || s.Online) SetAutoStart(true);
        if (s.Expired && wasOnline)
            tray.ShowBalloonTip(10000, UiText.Get("expiredTitle"), UiText.Get("expiredBody"), ToolTipIcon.Warning);
        wasOnline = s.Online;
    }

    [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint esFlags);
    const uint ES_CONTINUOUS = 0x80000000;
    const uint ES_SYSTEM_REQUIRED = 0x00000001;

    /// 连着微信时不让电脑自动睡眠（屏幕照常熄灭）。必须在界面线程上调用：状态跟着线程走。
    void SetAwake(bool online, bool preventSleep)
    {
        var mode = online && preventSleep ? 1 : 0;
        if (mode == awakeMode) return;
        awakeMode = mode;
        SetThreadExecutionState(mode == 1 ? ES_CONTINUOUS | ES_SYSTEM_REQUIRED : ES_CONTINUOUS);
    }

    static void SetAutoStart(bool on)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", writable: true);
            if (key == null) return;
            var cmd = $"\"{Application.ExecutablePath}\" --background";
            key.DeleteValue("NianNian", false); // 改名前的旧启动项
            if (on)
            {
                if (key.GetValue("loveo") as string != cmd) key.SetValue("loveo", cmd);
            }
            else if (key.GetValue("loveo") != null) key.DeleteValue("loveo", false);
        }
        catch { }
    }

    void ShowMain()
    {
        Opacity = 1;
        ShowInTaskbar = true;
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }

    void Quit()
    {
        quitting = true;
        Close();
    }

    void OnClosing(object? sender, FormClosingEventArgs e)
    {
        if (quitting || e.CloseReason == CloseReason.WindowsShutDown || e.CloseReason == CloseReason.TaskManagerClosing)
        {
            quitting = true;
            SetAwake(false, false);
            tray.Visible = false;
            StopServer();
            return;
        }
        // 关窗口 = 收到托盘，TA 继续在微信里回消息
        e.Cancel = true;
        Hide();
        var marker = Path.Combine(dataDir, "close-hint-shown");
        if (!File.Exists(marker))
        {
            File.WriteAllText(marker, "1");
            tray.ShowBalloonTip(5000, UiText.Get("stillRunningTitleWin"), UiText.Get("stillRunningBodyWin"), ToolTipIcon.Info);
        }
    }

    static string Page(string title, string detail)
    {
        static string Esc(string s) => s.Replace("&", "&amp;").Replace("<", "&lt;");
        var spinner = detail.Length == 0 ? "<div class=s></div>" : "";
        return "<!doctype html><meta charset=utf-8><style>" +
               "html,body{height:100%;margin:0;background:transparent;font:15px 'Segoe UI','Microsoft YaHei',sans-serif;color:#1d1d1f}" +
               "body{display:grid;place-items:center;text-align:center}b{display:block;font-size:17px;margin-bottom:6px}small{color:rgba(0,0,0,.5)}" +
               ".s{width:20px;height:20px;margin:0 auto 14px;border-radius:50%;border:2.2px solid rgba(0,0,0,.1);border-top-color:#1d1d1f;animation:r .8s linear infinite}" +
               "@keyframes r{to{transform:rotate(360deg)}}</style>" +
               $"<div>{spinner}<b>{Esc(title)}</b><small>{Esc(detail)}</small></div>";
    }
}
