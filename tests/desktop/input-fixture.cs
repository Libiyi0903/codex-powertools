using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

// Exercise the real Windows input path without typing, clicking or moving
// the pointer. Only the test process and its verified disposable client
// may receive the one-unit wheel event.
public static class InputFixture {
    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Gui {
        public int Size, Flags;
        public IntPtr Active, Focus, Capture, Menu, Move, Caret;
        public int Left, Top, Right, Bottom;
    }
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref Gui info);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern bool SystemParametersInfo(uint action, uint param, out uint value, uint flags);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    private static extern IntPtr CreateWindowEx(uint ex, string type, string title, uint style,
        int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr app, IntPtr param);
    [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, int x, int y, int delta, IntPtr extra);

    public static void Wheel(Process fixture, bool outside) {
        Point p;
        if (!GetCursorPos(out p) || fixture.HasExited) throw new Exception("No test desktop");
        IntPtr target = outside
            ? CreateWindowEx(0x08000088, "BUTTON", "", 0x90000000, p.X-16, p.Y-16, 32, 32,
                IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero)
            : fixture.MainWindowHandle;
        try {
            uint owner;
            int expected = outside ? Process.GetCurrentProcess().Id : fixture.Id;
            if (target == IntPtr.Zero || GetWindowThreadProcessId(target, out owner) == 0 || owner != expected)
                throw new Exception("Wrong input fixture");
            // Move only the isolated test window, and only if it misses the pointer.
            if (!outside && GetAncestor(WindowFromPoint(p), 2) != target)
                SetWindowPos(target, new IntPtr(-1), p.X-120, p.Y-110, 0, 0, 0x11);
            Thread.Sleep(60);
            uint routing;
            var gui = new Gui { Size = Marshal.SizeOf(typeof(Gui)) };
            if (!SystemParametersInfo(0x201C, 0, out routing, 0) || (routing != 2 && GetForegroundWindow() != target) ||
                !GetGUIThreadInfo(0, ref gui) || gui.Capture != IntPtr.Zero ||
                fixture.HasExited || !GetCursorPos(out p) || GetAncestor(WindowFromPoint(p), 2) != target ||
                GetWindowThreadProcessId(target, out owner) == 0 || owner != expected)
                throw new Exception("Cannot safely route wheel input to the fixture");
            mouse_event(0x800, 0, 0, 1, IntPtr.Zero);
            Thread.Sleep(150);
        } finally {
            if (outside && target != IntPtr.Zero) DestroyWindow(target);
        }
    }
}
