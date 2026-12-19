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

        public static int Request(Process client, string path, long birth) {
            if (client.HasExited || client.ProcessName != "ChatGPT" ||
                !String.Equals(client.MainModule.FileName, path, StringComparison.OrdinalIgnoreCase) ||
                client.SessionId != Process.GetCurrentProcess().SessionId ||
                client.StartTime.ToFileTimeUtc() != birth) return -1;
            var target = new Identity { Pid = (uint)client.Id, LowTime = (uint)birth, HighTime = (uint)(birth >> 32) };
            uint session;
            int result = RmStartSession(out session, 0, new StringBuilder(33));
            if (result != 0) return result;
            try {
                result = RmRegisterResources(session, 0, IntPtr.Zero, 1, new[] { target }, 0, IntPtr.Zero);
                if (result != 0) return result;
                uint needed, count = 1, reasons;
                var list = new ProcessInfo[1];
                result = RmGetList(session, out needed, ref count, list, out reasons);
                if (result != 0) return result;
                var found = list[0];
                if (count != 1 || reasons != 0 || found.Process.Pid != target.Pid ||
                    found.Process.LowTime != target.LowTime || found.Process.HighTime != target.HighTime ||
                    found.Session != client.SessionId || !String.IsNullOrEmpty(found.Service) ||
                    client.HasExited) return -2;
                // Zero explicitly excludes RmForceShutdown. Do not retry a refusal.
                return RmShutdown(session, 0, IntPtr.Zero);
            } finally {
                RmEndSession(session);
            }
        }
    }
}
