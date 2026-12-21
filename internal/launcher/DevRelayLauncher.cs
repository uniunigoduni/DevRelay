using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

[assembly: AssemblyTitle("DevRelay")]
[assembly: AssemblyProduct("DevRelay")]
[assembly: AssemblyDescription("DevRelay Windows launcher")]
[assembly: AssemblyCompany("DevRelay")]
[assembly: AssemblyVersion("0.5.2.0")]
[assembly: AssemblyFileVersion("0.5.2.0")]

internal static class Program
{
    private const int DialogHandledExitCode = 20;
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
        try
        {
            SetCurrentProcessExplicitAppUserModelID(AppUserModelId);
            string bootstrap = Path.Combine(root, "internal", "gui", "Bootstrap-DevRelayGui.ps1");
            if (!File.Exists(bootstrap))
            {
                string message = "DevRelay startup files were not found next to DevRelay.exe.\r\nExpected: " + bootstrap;
                logPath = AppendLog(root, message);
                ShowError(message + "\r\n\r\nLog: " + logPath);
                return 2;
            }

            string executable = Process.GetCurrentProcess().MainModule.FileName;
            TryEnsureStartMenuShortcut(executable, root);

            string powershellExe = ResolvePowerShellExecutable();
            if (powershellExe == null)
            {
                string message = "Windows PowerShell (powershell.exe) could not be found.";
                logPath = AppendLog(root, message);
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

            try
            {
                using (Process process = Process.Start(startInfo))
                {
                    if (process == null)
                    {
                        string message = "Failed to start Windows PowerShell for DevRelay bootstrap.";
                        logPath = AppendLog(root, message);
                        ShowError("DevRelay could not start.\r\n\r\n" + message + "\r\n\r\nLog: " + logPath);
                        return 4;
                    }

                    process.WaitForExit();
                    int exitCode = process.ExitCode;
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
            return 0;
        }
        catch (Exception ex)
        {
            string message = "DevRelay could not start.\r\n\r\n" + ex.Message;
            logPath = AppendLog(root, message + "\r\n" + ex.ToString());
            ShowError(message + "\r\n\r\nLog: " + logPath);
            return 1;
        }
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
