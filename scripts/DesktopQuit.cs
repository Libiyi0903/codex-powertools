// One regular Windows shutdown request for exactly the confirmed desktop.
// Register a PID plus its creation time, never a file, wildcard or service.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace CodexPowertools {
    public static class DesktopQuit {
        // FILETIME is two consecutive 32-bit fields with 4-byte alignment.
        [StructLayout(LayoutKind.Sequential)]
        private struct Identity {
            public uint Pid, LowTime, HighTime;
        }
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        private struct ProcessInfo {
            public Identity Process;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string Name;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service;
            public uint Type, Status, Session;
            [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
        }
        [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
        private static extern int RmStartSession(out uint handle, uint flags, StringBuilder key);
        [DllImport("rstrtmgr.dll", ExactSpelling=true)]
        private static extern int RmRegisterResources(uint handle, uint files, IntPtr paths,
            uint count, [In] Identity[] apps, uint services, IntPtr names);
        [DllImport("rstrtmgr.dll", ExactSpelling=true)]
        private static extern int RmGetList(uint handle, out uint needed, ref uint count,
            [Out] ProcessInfo[] apps, out uint reasons);
        [DllImport("rstrtmgr.dll", ExactSpelling=true)]
        private static extern int RmShutdown(uint handle, uint flags, IntPtr callback);
        [DllImport("rstrtmgr.dll", ExactSpelling=true)]
        private static extern int RmEndSession(uint handle);

        [StructLayout(LayoutKind.Sequential)]
        private struct LastInput { public uint Size, Tick; }
        [DllImport("user32.dll")]
        private static extern bool GetLastInputInfo(ref LastInput input);

        // Only compare session input timestamps. Never capture keys or window contents.
        public static long LastInputTick() {
            var input = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
            return GetLastInputInfo(ref input) ? (long)input.Tick : -1L;
        }

        private delegate bool WindowCallback(IntPtr hwnd, IntPtr unused);
        [DllImport("user32.dll")]
        private static extern bool EnumWindows(WindowCallback callback, IntPtr unused);
        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int length);
        [DllImport("user32.dll")]
        private static extern bool IsWindowEnabled(IntPtr hwnd);
        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr w, IntPtr l,
            uint flags, uint timeout, out IntPtr result);

        // MainWindowHandle excludes hidden login windows. Check the Electron
        // top-level widget (including a hidden one) and its message pump.
        public static bool WindowReady(Process client) {
            if (client.HasExited) return false;
            IntPtr window = IntPtr.Zero;
            var name = new StringBuilder(80);
            EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
                uint pid;
                GetWindowThreadProcessId(hwnd, out pid);
                if (pid != client.Id || GetWindow(hwnd, 4 /* GW_OWNER */) != IntPtr.Zero ||
                    GetClassName(hwnd, name, name.Capacity) == 0 || name.ToString() != "Chrome_WidgetWin_1")
                    return true;
                window = hwnd;
                return false;
            }, IntPtr.Zero);
            IntPtr reply;
            return window != IntPtr.Zero && IsWindowEnabled(window) &&
                SendMessageTimeout(window, 0 /* WM_NULL */, IntPtr.Zero, IntPtr.Zero,
                    2 /* SMTO_ABORTIFHUNG */, 150, out reply) != IntPtr.Zero && !client.HasExited;
        }

        public static int Request(Process client, string path, long birth) {
            string stage;
            return Request(client, path, birth, out stage);
        }

        public static int Request(Process client, string path, long birth, out string stage) {
            stage = "identity";
            if (client.HasExited || client.ProcessName != "ChatGPT" ||
                !String.Equals(client.MainModule.FileName, path, StringComparison.OrdinalIgnoreCase) ||
                client.SessionId != Process.GetCurrentProcess().SessionId ||
                client.StartTime.ToFileTimeUtc() != birth) return -1;
            var target = new Identity { Pid = (uint)client.Id, LowTime = (uint)birth, HighTime = (uint)(birth >> 32) };
            uint session;
            stage = "session";
            int result = RmStartSession(out session, 0, new StringBuilder(33));
            if (result != 0) return result;
            try {
                stage = "register";
                result = RmRegisterResources(session, 0, IntPtr.Zero, 1, new[] { target }, 0, IntPtr.Zero);
                if (result != 0) return result;
                uint needed, count = 1, reasons;
                var list = new ProcessInfo[1];
                stage = "list";
                result = RmGetList(session, out needed, ref count, list, out reasons);
                if (result != 0) return result;
                var found = list[0];
                stage = "verify";
                if (count != 1 || reasons != 0 || found.Process.Pid != target.Pid ||
                    found.Process.LowTime != target.LowTime || found.Process.HighTime != target.HighTime ||
                    found.Session != client.SessionId || !String.IsNullOrEmpty(found.Service) ||
                    client.HasExited) return -2;
                // Zero explicitly excludes RmForceShutdown.
                stage = "shutdown";
                return RmShutdown(session, 0, IntPtr.Zero);
            } finally {
                RmEndSession(session);
            }
        }
    }
}
