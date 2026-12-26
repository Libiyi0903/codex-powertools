// One regular Windows shutdown request for exactly the confirmed desktop.
// Register a PID plus its creation time, never a file, wildcard or service.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace CodexPowertools {
    // A short-lived, message-only window for one verified startup. Keep one
    // bit across focus changes and a blocking Restart Manager call. No hooks,
    // key codes, text, window titles or input history.
    public sealed class DesktopInput : IDisposable {
        [StructLayout(LayoutKind.Sequential)]
        private struct Device {
            public ushort Page, Usage;
            public uint Flags;
            public IntPtr Window;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Header {
            public uint Type, Size;
            public IntPtr Device, Param;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Mouse {
            public Header Header;
            public uint Flags;
            public ushort Buttons, Data;
            public uint RawButtons, X, Y, Extra;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Point { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Message {
            public IntPtr Window;
            public uint Id;
            public IntPtr WParam, LParam;
            public uint Time;
            public Point Position;
            public uint Private;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Gui {
            public int Size, Flags;
            public IntPtr Active, Focus, Capture, Menu, Move, Caret;
            public int Left, Top, Right, Bottom;
        }
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        private static extern IntPtr CreateWindowEx(uint ex, string type, string title, uint style,
            int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
        [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool RegisterRawInputDevices(Device[] devices, uint count, uint size);
        [DllImport("user32.dll")] private static extern uint GetRawInputData(IntPtr input, uint command, out Header result, ref uint size, uint header);
        [DllImport("user32.dll")] private static extern uint GetRawInputData(IntPtr input, uint command, out Mouse result, ref uint size, uint header);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref Gui info);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        private static extern bool SystemParametersInfo(uint action, uint param, out uint value, uint flags);
        [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point position);
        [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern uint MsgWaitForMultipleObjectsEx(uint count, IntPtr[] handles, uint ms, uint mask, uint flags);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        private static extern bool PeekMessage(out Message msg, IntPtr window, uint first, uint last, uint remove);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)]
        private static extern IntPtr DefWindowProc(IntPtr hwnd, uint id, IntPtr w, IntPtr l);

        private readonly int pid;
        private readonly Thread worker;
        private readonly ManualResetEvent stop = new ManualResetEvent(false);
        private readonly AutoResetEvent flush = new AutoResetEvent(false), done = new AutoResetEvent(false);
        private volatile string reason;

        public DesktopInput(Process client) {
            pid = client.Id;
            worker = new Thread(Watch) { IsBackground = true };
            worker.Start();
        }

        // Wait for registration and drain pending input before each exit decision.
        public string Check() {
            if (reason != null) return reason;
            flush.Set();
            return done.WaitOne(1000) ? reason : "input-unavailable";
        }

        public void Dispose() {
            stop.Set();
            worker.Join();
            stop.Dispose();
            flush.Dispose();
            done.Dispose();
        }

        private void CheckWindow(IntPtr window) {
            IntPtr root = GetAncestor(window, 2 /* GA_ROOT */);
            uint owner;
            if (root == IntPtr.Zero || GetWindowThreadProcessId(root, out owner) == 0) {
                reason = "input-unavailable";
            } else if (owner == pid && IsWindowVisible(root)) {
                reason = "input-active";
            }
        }

        private void CheckFocus() {
            IntPtr window = GetForegroundWindow();
            if (window == IntPtr.Zero) {
                var gui = new Gui { Size = Marshal.SizeOf(typeof(Gui)) };
                if (GetGUIThreadInfo(0, ref gui))
                    window = gui.Focus != IntPtr.Zero ? gui.Focus : gui.Active;
            }
            CheckWindow(window);
        }

        private void Observe(Message message) {
            const uint RID_HEADER = 0x10000005, RID_INPUT = 0x10000003;
            Header header;
            uint bytes = (uint)Marshal.SizeOf(typeof(Header)), size = bytes;
            if (GetRawInputData(message.LParam, RID_HEADER, out header, ref size, bytes) != bytes) {
                reason = "input-unavailable";
                return;
            }
            if (header.Type == 1 /* keyboard */) {
                // Never request RID_INPUT for a keyboard.
                CheckFocus();
            } else if (header.Type == 0 /* mouse */) {
                Mouse mouse;
                size = (uint)Marshal.SizeOf(typeof(Mouse));
                if (GetRawInputData(message.LParam, RID_INPUT, out mouse, ref size, bytes) != size) {
                    reason = "input-unavailable";
                    return;
                }
                // Button down (including side buttons) or vertical/horizontal
                // wheel. Moving across the window alone is not interaction.
                const int down = 0x155, wheel = 0xC00;
                if ((mouse.Buttons & (down | wheel)) == 0) return;
                var gui = new Gui { Size = Marshal.SizeOf(typeof(Gui)) };
                if (GetGUIThreadInfo(0, ref gui) && gui.Capture != IntPtr.Zero) {
                    CheckWindow(gui.Capture);
                    return;
                }
                if ((mouse.Buttons & wheel) != 0) {
                    uint routing;
                    if (!SystemParametersInfo(0x201C /* SPI_GETMOUSEWHEELROUTING */, 0, out routing, 0)) {
                        reason = "input-unavailable";
                        return;
                    }
                    // Both focus and legacy hybrid routing use focus for desktop apps.
                    if (routing < 2) { CheckFocus(); return; }
                }
                CheckWindow(WindowFromPoint(message.Position));
            }
        }

        private static bool Register(IntPtr hwnd) {
            uint flags = hwnd == IntPtr.Zero ? 1u /* REMOVE */ : 0x100u /* INPUTSINK */;
            return RegisterRawInputDevices(new[] {
                new Device { Page=1, Usage=2, Flags=flags, Window=hwnd },
                new Device { Page=1, Usage=6, Flags=flags, Window=hwnd }
            }, 2, (uint)Marshal.SizeOf(typeof(Device)));
        }

        private void Watch() {
            IntPtr window = IntPtr.Zero;
            bool registered = false;
            try {
                window = CreateWindowEx(0, "STATIC", null, 0, 0, 0, 0, 0,
                    new IntPtr(-3) /* HWND_MESSAGE */, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
                if (window == IntPtr.Zero || !(registered = Register(window))) return;
                var handles = new[] { stop.SafeWaitHandle.DangerousGetHandle(), flush.SafeWaitHandle.DangerousGetHandle() };
                const uint WM_INPUT = 0xFF;
                while (reason == null) {
                    uint signal = MsgWaitForMultipleObjectsEx(2, handles, uint.MaxValue, 0x400 /* QS_RAWINPUT */, 4 /* MWMO_INPUTAVAILABLE */);
                    if (signal == 0 || signal > 2) return;
                    Message msg;
                    while (reason == null && !stop.WaitOne(0) && PeekMessage(out msg, window, WM_INPUT, WM_INPUT, 1)) {
                        if (msg.Id != WM_INPUT) return;
                        Observe(msg);
                        DefWindowProc(window, msg.Id, msg.WParam, msg.LParam);
                    }
                    if (signal == 1) done.Set();
                }
            } catch (Exception) {
                reason = "input-unavailable";
            } finally {
                if (reason == null) reason = "input-unavailable";
                done.Set();
                if (registered) Register(IntPtr.Zero);
                if (window != IntPtr.Zero) DestroyWindow(window);
            }
        }
    }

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
            return Request(client, path, birth, out stage, null);
        }

        public static int Request(Process client, string path, long birth, out string stage, DesktopInput guard) {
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
                // Registration and verification may take time. Recheck immediately
                // before the first (or retried) automatic shutdown request.
                if (guard != null) {
                    string blocked = guard.Check();
                    if (blocked != null) { stage = blocked; return -3; }
                }
                // Zero explicitly excludes RmForceShutdown.
                stage = "shutdown";
                return RmShutdown(session, 0, IntPtr.Zero);
            } finally {
                RmEndSession(session);
            }
        }
    }
}
