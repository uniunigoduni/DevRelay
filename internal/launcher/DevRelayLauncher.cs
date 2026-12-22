using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("DevRelay")]
[assembly: AssemblyProduct("DevRelay")]
[assembly: AssemblyDescription("DevRelay Windows launcher")]
[assembly: AssemblyCompany("DevRelay")]
[assembly: AssemblyVersion("0.5.2.0")]
[assembly: AssemblyFileVersion("0.5.2.0")]

internal static class Program
{
    private const int DialogHandledExitCode = 20;
    private const int FallbackToPowerShellExitCode = 21;
    private const int AlreadyRunningGuiExitCode = 22;
    private const int AlreadyRunningSetupExitCode = 23;
    private const string BootstrapMutexName = "Local\\DevRelayGuiBootstrap";
    private const string AppUserModelId = "DevRelay.Desktop";
    private static readonly PropertyKey AppIdKey = new PropertyKey(
        new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), 5);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(IntPtr hwnd, string text, string caption, uint type);

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropVariant value);

    [STAThread]
    private static int Main()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        string logPath = GetLogPath(root);
        string splashCloseFile = Path.Combine(Path.GetTempPath(), "devrelay-splash-" + Guid.NewGuid().ToString("N") + ".close");
        NativeSplash splash = null;
        try
        {
            SetCurrentProcessExplicitAppUserModelID(AppUserModelId);
            if (!String.Equals(Environment.GetEnvironmentVariable("DEVRELAY_BOOTSTRAP_SKIP_SPLASH"), "1", StringComparison.Ordinal) && !String.Equals(Environment.GetEnvironmentVariable("DEVRELAY_BOOTSTRAP_NO_DIALOG"), "1", StringComparison.Ordinal))
            {
                splash = NativeSplash.Start(splashCloseFile, 25000, DetectDarkTheme(root));
            }
            string bootstrap = Path.Combine(root, "internal", "gui", "Bootstrap-DevRelayGui.ps1");
            if (!File.Exists(bootstrap))
            {
                string message = "DevRelay startup files were not found next to DevRelay.exe.\r\nExpected: " + bootstrap;
                logPath = AppendLog(root, message);
                if (splash != null) splash.CloseImmediate();
                ShowError(message + "\r\n\r\nLog: " + logPath);
                return 2;
            }

            string executable = Process.GetCurrentProcess().MainModule.FileName;
            TryEnsureStartMenuShortcut(executable, root);

            int fastPathResult = TryRunNodeFastPath(root, splash, splashCloseFile);
            if (fastPathResult != FallbackToPowerShellExitCode)
            {
                TryDeleteFile(splashCloseFile);
                return fastPathResult;
            }

            string powershellExe = ResolvePowerShellExecutable();
            if (powershellExe == null)
            {
                string message = "Windows PowerShell (powershell.exe) could not be found.";
                logPath = AppendLog(root, message);
                if (splash != null) splash.CloseImmediate();
                ShowError("DevRelay could not start.\r\n\r\n" + message + "\r\n\r\nLog: " + logPath);
                return 3;
            }

            string tempId = Guid.NewGuid().ToString("N");
            string outFile = Path.Combine(Path.GetTempPath(), "devrelay-launch-" + tempId + ".out.tmp");
            string errFile = Path.Combine(Path.GetTempPath(), "devrelay-launch-" + tempId + ".err.tmp");
            string runnerScript =
                "$ErrorActionPreference = 'Stop'; " +
                "$global:LASTEXITCODE = 0; " +
                "$outPath = [Environment]::GetEnvironmentVariable('DEVRELAY_LAUNCHER_OUT'); " +
                "$errPath = [Environment]::GetEnvironmentVariable('DEVRELAY_LAUNCHER_ERR'); " +
                "$target = [Environment]::GetEnvironmentVariable('DEVRELAY_LAUNCHER_SCRIPT'); " +
                "try { & $target 1> $outPath 2> $errPath; exit [int]$global:LASTEXITCODE } " +
                "catch { [IO.File]::AppendAllText($errPath, $_.ToString() + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false))); exit 1 }";
            string encodedCommand = Convert.ToBase64String(Encoding.Unicode.GetBytes(runnerScript));

            ProcessStartInfo startInfo = new ProcessStartInfo();
            startInfo.FileName = powershellExe;
            startInfo.Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand " + encodedCommand;
            startInfo.WorkingDirectory = Path.Combine(root, "internal");
            startInfo.UseShellExecute = false;
            startInfo.CreateNoWindow = true;
            startInfo.WindowStyle = ProcessWindowStyle.Hidden;
            startInfo.EnvironmentVariables["DEVRELAY_LAUNCHER_SCRIPT"] = bootstrap;
            startInfo.EnvironmentVariables["DEVRELAY_LAUNCHER_OUT"] = outFile;
            startInfo.EnvironmentVariables["DEVRELAY_LAUNCHER_ERR"] = errFile;
            startInfo.EnvironmentVariables["DEVRELAY_SPLASH_CLOSE_FILE"] = splashCloseFile;

            try
            {
                using (Process process = Process.Start(startInfo))
                {
                    if (process == null)
                    {
                        if (splash != null) splash.CloseImmediate();
                        string message = "Failed to start Windows PowerShell for DevRelay bootstrap.";
                        logPath = AppendLog(root, message);
                        ShowError("DevRelay could not start.\r\n\r\n" + message + "\r\n\r\nLog: " + logPath);
                        return 4;
                    }

                    process.WaitForExit();
                    int exitCode = process.ExitCode;
                    if (exitCode != 0)
                    {
                        if (splash != null) splash.CloseImmediate();
                    }
                    if (exitCode != 0 && exitCode != DialogHandledExitCode)
                    {
                        string errText = ReadTextSafe(errFile).Trim();
                        string outText = ReadTextSafe(outFile).Trim();
                        string combined;
                        if (errText.Length > 0 && outText.Length > 0) combined = errText + "\r\n" + outText;
                        else if (errText.Length > 0) combined = errText;
                        else combined = outText;

                        string summary = "DevRelay startup script failed unexpectedly (exit code " + exitCode + ").";
                        logPath = AppendLog(root, combined.Length > 0 ? summary + "\r\n" + combined : summary);
                        string dialog = summary;
                        if (combined.Length > 0) dialog += "\r\n\r\n" + TailText(combined, 1200);
                        dialog += "\r\n\r\nLog: " + logPath;
                        ShowError(dialog);
                        return exitCode;
                    }
                }
            }
            finally
            {
                TryDeleteFile(outFile);
                TryDeleteFile(errFile);
            }
            if (splash != null) splash.WaitForSignalOrTimeout(10000);
            TryDeleteFile(splashCloseFile);
            return 0;
        }
        catch (Exception ex)
        {
            if (splash != null) splash.CloseImmediate();
            TryDeleteFile(splashCloseFile);
            string message = "DevRelay could not start.\r\n\r\n" + ex.Message;
            logPath = AppendLog(root, message + "\r\n" + ex.ToString());
            ShowError(message + "\r\n\r\nLog: " + logPath);
            return 1;
        }
    }

    private static int TryRunNodeFastPath(string root, NativeSplash splash, string splashCloseFile)
    {
        string nodeBootstrap = Path.Combine(root, "internal", "gui", "windows-bootstrap.mjs");
        if (!File.Exists(nodeBootstrap)) return FallbackToPowerShellExitCode;

        string refreshedPath = BuildRefreshedPath();
        string nodeExe = ResolveNodeExecutable(refreshedPath);
        if (nodeExe == null) return FallbackToPowerShellExitCode;

        Mutex mutex = null;
        bool ownsMutex = false;
        try
        {
            mutex = new Mutex(false, BootstrapMutexName);
            try
            {
                ownsMutex = mutex.WaitOne(0);
            }
            catch (AbandonedMutexException)
            {
                ownsMutex = true;
            }
            if (!ownsMutex)
            {
                if (splash != null) splash.CloseImmediate();
                return 0;
            }

            ProcessStartInfo startInfo = new ProcessStartInfo();
            startInfo.FileName = nodeExe;
            startInfo.Arguments = "\"" + nodeBootstrap + "\"";
            startInfo.WorkingDirectory = Path.Combine(root, "internal");
            startInfo.UseShellExecute = false;
            startInfo.CreateNoWindow = true;
            startInfo.WindowStyle = ProcessWindowStyle.Hidden;
            startInfo.EnvironmentVariables["PATH"] = refreshedPath;
            startInfo.EnvironmentVariables["DEVRELAY_SPLASH_CLOSE_FILE"] = splashCloseFile;

            using (Process process = Process.Start(startInfo))
            {
                if (process == null) return FallbackToPowerShellExitCode;
                process.WaitForExit();
                int exitCode = process.ExitCode;
                if (exitCode == 0)
                {
                    if (splash != null) splash.WaitForSignalOrTimeout(10000);
                    return 0;
                }
                if (exitCode == DialogHandledExitCode)
                {
                    if (splash != null) splash.CloseImmediate();
                    return 0;
                }
                if (exitCode == AlreadyRunningGuiExitCode || exitCode == AlreadyRunningSetupExitCode)
                {
                    if (splash != null) splash.CloseImmediate();
                    ShowAlreadyRunning(root, exitCode == AlreadyRunningSetupExitCode);
                    return 0;
                }
                return FallbackToPowerShellExitCode;
            }
        }
        catch
        {
            return FallbackToPowerShellExitCode;
        }
        finally
        {
            if (mutex != null)
            {
                if (ownsMutex)
                {
                    try { mutex.ReleaseMutex(); } catch { }
                }
                mutex.Dispose();
            }
        }
    }

    private static string BuildRefreshedPath()
    {
        string currentPath = Environment.GetEnvironmentVariable("PATH") ?? String.Empty;
        if (String.Equals(Environment.GetEnvironmentVariable("DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH"), "1", StringComparison.Ordinal))
        {
            return currentPath;
        }

        List<string> segments = new List<string>();
        HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        string pf = Environment.GetEnvironmentVariable("ProgramFiles");
        string pf86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
        string localAppData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        string[] sources = new string[]
        {
            Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.Machine),
            Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User),
            currentPath,
            !String.IsNullOrEmpty(pf) ? Path.Combine(pf, "nodejs") : null,
            !String.IsNullOrEmpty(pf86) ? Path.Combine(pf86, "nodejs") : null,
            !String.IsNullOrEmpty(localAppData) ? Path.Combine(localAppData, "Programs", "nodejs") : null
        };

        foreach (string source in sources)
        {
            if (String.IsNullOrEmpty(source)) continue;
            foreach (string rawPart in source.Split(';'))
            {
                string part = rawPart.Trim();
                if (part.Length == 0) continue;
                if (seen.Add(part)) segments.Add(part);
            }
        }
        return String.Join(";", segments.ToArray());
    }

    private static string ResolveNodeExecutable(string pathEnv)
    {
        if (String.IsNullOrEmpty(pathEnv)) return null;
        foreach (string rawDir in pathEnv.Split(';'))
        {
            string dir = rawDir.Trim();
            if (dir.Length == 0) continue;
            try
            {
                string candidate = Path.Combine(dir, "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch { }
        }
        return null;
    }

    private static void ShowAlreadyRunning(string root, bool isSetup)
    {
        string portEnv = Environment.GetEnvironmentVariable(isSetup ? "DEVRELAY_BOOTSTRAP_SETUP_PORT" : "DEVRELAY_BOOTSTRAP_GUI_PORT");
        int port;
        if (!int.TryParse(portEnv, out port) || port <= 0)
        {
            port = isSetup ? 7319 : 7318;
        }
        string headline = isSetup
            ? "DevRelay Connection Setup is already running on 127.0.0.1:" + port + "."
            : "DevRelay is already running on 127.0.0.1:" + port + ".";
        string logPath = GetLogPath(root);
        if (!File.Exists(logPath))
        {
            string fallback = Path.Combine(Path.GetTempPath(), "devrelay-launcher.log");
            if (File.Exists(fallback)) logPath = fallback;
        }
        string message = headline + "\r\n\r\n" +
            "If you do not see the window, it may be minimized, on another desktop, or running in another session (such as a background or SSH session). Close the existing DevRelay process and try again.\r\n\r\n" +
            "Log: " + logPath;
        MessageBoxW(IntPtr.Zero, message, "DevRelay", 0x00000040u | 0x00010000u | 0x00040000u);
    }

    private static string ResolvePowerShellExecutable()
    {
        string windir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        if (!String.IsNullOrEmpty(windir))
        {
            string systemPs = Path.Combine(windir, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
            if (File.Exists(systemPs)) return systemPs;
        }
        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? String.Empty;
        foreach (string dir in pathEnv.Split(';'))
        {
            string trimmed = dir.Trim();
            if (trimmed.Length == 0) continue;
            try
            {
                string candidate = Path.Combine(trimmed, "powershell.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch { }
        }
        return null;
    }

    private static bool DetectDarkTheme(string root)
    {
        try
        {
            string settingsPath = Path.Combine(root, "internal", ".devrelay", "gui-settings.json");
            if (File.Exists(settingsPath))
            {
                string raw = File.ReadAllText(settingsPath, Encoding.UTF8);
                return raw.IndexOf("black-soft", StringComparison.OrdinalIgnoreCase) >= 0;
            }
        }
        catch { }
        return false;
    }

    private static string GetLogPath(string root)
    {
        return Path.Combine(root, "internal", ".devrelay", "launcher.log");
    }

    private static string AppendLog(string root, string message)
    {
        string line = DateTime.UtcNow.ToString("o") + " [LAUNCHER] " + message + Environment.NewLine;
        string[] candidates = new string[]
        {
            GetLogPath(root),
            Path.Combine(Path.GetTempPath(), "devrelay-launcher.log")
        };
        foreach (string candidate in candidates)
        {
            try
            {
                string parent = Path.GetDirectoryName(candidate);
                if (!String.IsNullOrEmpty(parent) && !Directory.Exists(parent))
                {
                    Directory.CreateDirectory(parent);
                }
                File.AppendAllText(candidate, line, new UTF8Encoding(false));
                return candidate;
            }
            catch { }
        }
        return candidates[0];
    }

    private static string ReadTextSafe(string path)
    {
        try
        {
            if (File.Exists(path)) return File.ReadAllText(path);
        }
        catch { }
        return String.Empty;
    }

    private static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch { }
    }

    private static string TailText(string text, int maxChars)
    {
        if (text.Length <= maxChars) return text;
        return "...(truncated)\r\n" + text.Substring(text.Length - maxChars);
    }

    private static void TryEnsureStartMenuShortcut(string executable, string root)
    {
        if (String.Equals(Environment.GetEnvironmentVariable("DEVRELAY_BOOTSTRAP_NO_DIALOG"), "1", StringComparison.Ordinal))
        {
            return;
        }
        object shellLinkObject = null;
        PropVariant appId = new PropVariant();
        try
        {
            string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            if (String.IsNullOrEmpty(programs)) return;
            string shortcutPath = Path.Combine(programs, "DevRelay.lnk");

            shellLinkObject = new ShellLink();
            IShellLinkW shellLink = (IShellLinkW)shellLinkObject;
            shellLink.SetPath(executable);
            shellLink.SetWorkingDirectory(root);
            shellLink.SetDescription("DevRelay");
            shellLink.SetIconLocation(executable, 0);
            shellLink.SetShowCmd(1);

            IPropertyStore properties = (IPropertyStore)shellLinkObject;
            appId = PropVariant.FromString(AppUserModelId);
            PropertyKey appIdKey = AppIdKey;
            int result = properties.SetValue(ref appIdKey, ref appId);
            if (result < 0) Marshal.ThrowExceptionForHR(result);
            result = properties.Commit();
            if (result < 0) Marshal.ThrowExceptionForHR(result);

            ((IPersistFile)shellLinkObject).Save(shortcutPath, true);
        }
        catch
        {
            // Shortcut creation is best-effort; DevRelay itself can still start.
        }
        finally
        {
            if (appId.PointerValue != IntPtr.Zero) PropVariantClear(ref appId);
            if (shellLinkObject != null && Marshal.IsComObject(shellLinkObject))
                Marshal.FinalReleaseComObject(shellLinkObject);
        }
    }

    private static void ShowError(string message)
    {
        MessageBoxW(IntPtr.Zero, message, "DevRelay", 0x00000010u | 0x00010000u | 0x00040000u);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct PropertyKey
    {
        public Guid FormatId;
        public uint PropertyId;

        public PropertyKey(Guid formatId, uint propertyId)
        {
            FormatId = formatId;
            PropertyId = propertyId;
        }
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct PropVariant
    {
        [FieldOffset(0)] public ushort VarType;
        [FieldOffset(8)] public IntPtr PointerValue;

        public static PropVariant FromString(string value)
        {
            PropVariant result = new PropVariant();
            result.VarType = 31; // VT_LPWSTR
            result.PointerValue = Marshal.StringToCoTaskMemUni(value);
            return result;
        }
    }

    [ComImport]
    [Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink
    {
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant value);
        [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant value);
        [PreserveSig] int Commit();
    }

    [ComImport]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    [Guid("000214F9-0000-0000-C000-000000000046")]
    private interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int maxPath, IntPtr findData, uint flags);
        void GetIDList(out IntPtr itemIdList);
        void SetIDList(IntPtr itemIdList);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder name, int maxName);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder directory, int maxPath);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string directory);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder arguments, int maxPath);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string arguments);
        void GetHotkey(out short hotkey);
        void SetHotkey(short hotkey);
        void GetShowCmd(out int showCommand);
        void SetShowCmd(int showCommand);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder iconPath, int maxPath, out int iconIndex);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string iconPath, int iconIndex);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string relativePath, uint reserved);
        void Resolve(IntPtr hwnd, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string file);
    }
}

internal sealed class NativeSplash
{
    private const uint WS_POPUP = 0x80000000u;
    private const uint WS_VISIBLE = 0x10000000u;
    private const uint WS_EX_TOPMOST = 0x00000008u;
    private const uint WS_EX_TOOLWINDOW = 0x00000080u;
    private const uint WM_PAINT = 0x000Fu;
    private const uint WM_CLOSE = 0x0010u;
    private const uint WM_DESTROY = 0x0002u;
    private const uint WM_TIMER = 0x0113u;
    private const uint WM_ERASEBKGND = 0x0014u;
    private const uint DT_LEFT = 0x00000000u;
    private const uint DT_SINGLELINE = 0x00000020u;
    private const uint DT_VCENTER = 0x00000004u;
    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;
    private const int LOGPIXELSX = 88;
    private const int TRANSPARENT = 1;
    private const int FW_SEMIBOLD = 600;
    private const int FW_NORMAL = 400;
    private const uint DWMWA_WINDOW_CORNER_PREFERENCE = 33u;
    private const uint DWMWA_BORDER_COLOR = 34u;
    private const int DWMWCP_ROUND = 2;
    private const int BaseWidth = 264;
    private const int BaseHeight = 76;

    private delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    private readonly string _signalFile;
    private readonly int _timeoutMs;
    private readonly bool _darkTheme;
    private readonly ManualResetEvent _closedEvent = new ManualResetEvent(false);
    private volatile IntPtr _hwnd = IntPtr.Zero;
    private volatile bool _closeRequested;
    private int _width = BaseWidth;
    private int _height = BaseHeight;
    private double _scale = 1.0;
    private bool _dwmRounded;
    private WndProcDelegate _wndProc;
    private Thread _thread;

    private NativeSplash(string signalFile, int timeoutMs, bool darkTheme)
    {
        _signalFile = signalFile;
        _timeoutMs = timeoutMs;
        _darkTheme = darkTheme;
    }

    public static NativeSplash Start(string signalFile, int timeoutMs, bool darkTheme)
    {
        try
        {
            NativeSplash splash = new NativeSplash(signalFile, timeoutMs, darkTheme);
            splash._thread = new Thread(splash.RunMessageLoop);
            splash._thread.IsBackground = true;
            splash._thread.SetApartmentState(ApartmentState.STA);
            splash._thread.Start();
            return splash;
        }
        catch
        {
            return null;
        }
    }

    public void CloseImmediate()
    {
        _closeRequested = true;
        IntPtr hwnd = _hwnd;
        if (hwnd != IntPtr.Zero) PostMessageW(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        _closedEvent.WaitOne(1500);
    }

    public void WaitForSignalOrTimeout(int waitMs)
    {
        if (!_closedEvent.WaitOne(waitMs))
        {
            CloseImmediate();
        }
    }

    private int ScalePx(int px)
    {
        return (int)Math.Round(px * _scale);
    }

    private void RunMessageLoop()
    {
        IntPtr hInstance = GetModuleHandleW(null);
        string className = "DevRelayStartupSplash_" + Guid.NewGuid().ToString("N");
        _wndProc = HandleMessage;

        try
        {
            IntPtr screenDc = GetDC(IntPtr.Zero);
            if (screenDc != IntPtr.Zero)
            {
                try
                {
                    int dpi = GetDeviceCaps(screenDc, LOGPIXELSX);
                    if (dpi >= 96) _scale = dpi / 96.0;
                }
                finally
                {
                    ReleaseDC(IntPtr.Zero, screenDc);
                }
            }
            _width = ScalePx(BaseWidth);
            _height = ScalePx(BaseHeight);

            WNDCLASSEXW wc = new WNDCLASSEXW();
            wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEXW));
            wc.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc);
            wc.hInstance = hInstance;
            wc.lpszClassName = className;

            if (RegisterClassExW(ref wc) == 0) return;

            int screenW = GetSystemMetrics(SM_CXSCREEN);
            int screenH = GetSystemMetrics(SM_CYSCREEN);
            int x = Math.Max(0, (screenW - _width) / 2);
            int y = Math.Max(0, (screenH - _height) / 2);

            IntPtr hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                className,
                "DevRelay",
                WS_POPUP | WS_VISIBLE,
                x, y, _width, _height,
                IntPtr.Zero, IntPtr.Zero, hInstance, IntPtr.Zero
            );
            if (hwnd == IntPtr.Zero) return;
            _hwnd = hwnd;

            try
            {
                int pref = DWMWCP_ROUND;
                if (DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref pref, sizeof(int)) == 0)
                {
                    _dwmRounded = true;
                }
                // Match DevRelay --line: #3a3a3a (dark) or #d4d4d4 (light) in COLORREF (0x00BBGGRR)
                int borderColor = _darkTheme ? 0x003A3A3A : 0x00D4D4D4;
                DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, ref borderColor, sizeof(int));
            }
            catch { }

            ShowWindow(hwnd, 8); // SW_SHOWNA (do not steal focus)
            UpdateWindow(hwnd);
            SetTimer(hwnd, new IntPtr(1), 25u, IntPtr.Zero);

            int startedAt = Environment.TickCount;
            if (_closeRequested || File.Exists(_signalFile))
            {
                PostMessageW(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            }

            MSG msg;
            while (GetMessageW(out msg, IntPtr.Zero, 0u, 0u) > 0)
            {
                if (msg.message == WM_TIMER)
                {
                    int elapsed = unchecked(Environment.TickCount - startedAt);
                    if (_closeRequested || elapsed >= _timeoutMs || File.Exists(_signalFile))
                    {
                        PostMessageW(hwnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                    }
                }
                TranslateMessage(ref msg);
                DispatchMessageW(ref msg);
            }
        }
        catch
        {
            // Splash is strictly best-effort and must never block DevRelay startup.
        }
        finally
        {
            _hwnd = IntPtr.Zero;
            _closedEvent.Set();
        }
    }

    private IntPtr HandleMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_ERASEBKGND) return new IntPtr(1);
        if (msg == WM_PAINT)
        {
            PAINTSTRUCT ps;
            IntPtr hdc = BeginPaint(hwnd, out ps);
            if (hdc != IntPtr.Zero)
            {
                try
                {
                    // DevRelay exact tokens:
                    // white-soft: bg #ffffff, text #2b2b2b, muted #707070, line #d4d4d4
                    // black-soft: bg #000000, text #d6d6d6, muted #8a8a8a, line #3a3a3a
                    uint bgCol = _darkTheme ? 0x00000000u : 0x00FFFFFFu;
                    uint lineCol = _darkTheme ? 0x003A3A3Au : 0x00D4D4D4u;
                    uint textCol = _darkTheme ? 0x00D6D6D6u : 0x002B2B2Bu;
                    uint mutedCol = _darkTheme ? 0x008A8A8Au : 0x00707070u;

                    RECT full = new RECT { Left = 0, Top = 0, Right = _width, Bottom = _height };
                    IntPtr bgBrush = CreateSolidBrush(bgCol);
                    IntPtr borderBrush = _dwmRounded ? IntPtr.Zero : CreateSolidBrush(lineCol);
                    try
                    {
                        FillRect(hdc, ref full, bgBrush);
                        if (borderBrush != IntPtr.Zero) FrameRect(hdc, ref full, borderBrush);
                    }
                    finally
                    {
                        if (bgBrush != IntPtr.Zero) DeleteObject(bgBrush);
                        if (borderBrush != IntPtr.Zero) DeleteObject(borderBrush);
                    }

                    SetBkMode(hdc, TRANSPARENT);
                    int padX = ScalePx(20);

                    IntPtr titleFont = CreateFontW(-ScalePx(15), 0, 0, 0, FW_SEMIBOLD, 0, 0, 0, 1, 0, 0, 5, 0x31, "Noto Sans Mono");
                    IntPtr oldFont = titleFont != IntPtr.Zero ? SelectObject(hdc, titleFont) : IntPtr.Zero;
                    SetTextColor(hdc, textCol);
                    RECT titleRect = new RECT { Left = padX, Top = ScalePx(15), Right = _width - padX, Bottom = ScalePx(39) };
                    DrawTextW(hdc, "DevRelay", -1, ref titleRect, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                    if (oldFont != IntPtr.Zero) SelectObject(hdc, oldFont);
                    if (titleFont != IntPtr.Zero) DeleteObject(titleFont);

                    IntPtr subFont = CreateFontW(-ScalePx(12), 0, 0, 0, FW_NORMAL, 0, 0, 0, 1, 0, 0, 5, 0x31, "Noto Sans Mono");
                    oldFont = subFont != IntPtr.Zero ? SelectObject(hdc, subFont) : IntPtr.Zero;
                    SetTextColor(hdc, mutedCol);
                    RECT subRect = new RECT { Left = padX, Top = ScalePx(41), Right = _width - padX, Bottom = ScalePx(61) };
                    DrawTextW(hdc, "Starting...", -1, ref subRect, DT_LEFT | DT_SINGLELINE | DT_VCENTER);
                    if (oldFont != IntPtr.Zero) SelectObject(hdc, oldFont);
                    if (subFont != IntPtr.Zero) DeleteObject(subFont);
                }
                finally
                {
                    EndPaint(hwnd, ref ps);
                }
            }
            return IntPtr.Zero;
        }
        if (msg == WM_CLOSE)
        {
            KillTimer(hwnd, new IntPtr(1));
            DestroyWindow(hwnd);
            return IntPtr.Zero;
        }
        if (msg == WM_DESTROY)
        {
            PostQuitMessage(0);
            return IntPtr.Zero;
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WNDCLASSEXW
    {
        public uint cbSize;
        public uint style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PAINTSTRUCT
    {
        public IntPtr hdc;
        public int fErase;
        public RECT rcPaint;
        public int fRestore;
        public int fIncUpdate;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)]
        public byte[] rgbReserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandleW(string lpModuleName);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, uint dwAttribute, ref int pvAttribute, int cbAttribute);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("gdi32.dll")]
    private static extern int GetDeviceCaps(IntPtr hdc, int nIndex);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern ushort RegisterClassExW(ref WNDCLASSEXW lpwcx);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateWindowExW(
        uint dwExStyle, string lpClassName, string lpWindowName, uint dwStyle,
        int x, int y, int nWidth, int nHeight,
        IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool UpdateWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr SetTimer(IntPtr hWnd, IntPtr nIDEvent, uint uElapse, IntPtr lpTimerFunc);

    [DllImport("user32.dll")]
    private static extern bool KillTimer(IntPtr hWnd, IntPtr uIDEvent);

    [DllImport("user32.dll")]
    private static extern int GetMessageW(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessageW(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DefWindowProcW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern void PostQuitMessage(int nExitCode);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")]
    private static extern IntPtr BeginPaint(IntPtr hWnd, out PAINTSTRUCT lpPaint);

    [DllImport("user32.dll")]
    private static extern bool EndPaint(IntPtr hWnd, ref PAINTSTRUCT lpPaint);

    [DllImport("user32.dll")]
    private static extern int FillRect(IntPtr hDC, ref RECT lprc, IntPtr hbr);

    [DllImport("user32.dll")]
    private static extern int FrameRect(IntPtr hDC, ref RECT lprc, IntPtr hbr);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int DrawTextW(IntPtr hdc, string lpchText, int cchText, ref RECT lprc, uint format);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateSolidBrush(uint crColor);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr hObject);

    [DllImport("gdi32.dll")]
    private static extern int SetBkMode(IntPtr hdc, int mode);

    [DllImport("gdi32.dll")]
    private static extern uint SetTextColor(IntPtr hdc, uint color);

    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr hdc, IntPtr h);

    [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFontW(
        int cHeight, int cWidth, int cEscapement, int cOrientation, int cWeight,
        uint bItalic, uint bUnderline, uint bStrikeOut, uint iCharSet,
        uint iOutPrecision, uint iClipPrecision, uint iQuality, uint iPitchAndFamily,
        string pszFaceName);
}
