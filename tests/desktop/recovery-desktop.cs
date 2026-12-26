using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

// The job has no name and starts empty. Assign only the fresh, suspended
// test controller. Never open another process or change the input desktop.
public static class RecoveryDesktop {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Startup {
        public int cb;
        public string reserved, desktop, title;
        public uint x, y, w, h, cx, cy, fill, flags;
        public ushort show, reserved2;
        public IntPtr buffer, input, output, error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Info { public IntPtr process, thread; public int pid, tid; }

    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateDesktop(string name, string device, IntPtr mode, uint flags, uint access, IntPtr attrs);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string exe, StringBuilder line, IntPtr p, IntPtr t, bool inherit,
        uint flags, IntPtr environment, string cwd, ref Startup si, out Info pi);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateJobObject(IntPtr h, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    public static void Run(string node, string script, string cwd, string block) {
        string name = "PowertoolsFixture" + Guid.NewGuid().ToString("N");
        IntPtr desktop = CreateDesktop(name, null, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception();
        var si = new Startup { cb=Marshal.SizeOf<Startup>(), desktop=name, flags=1, show=0 };
        var line = new StringBuilder("\"" + node + "\" \"" + script + "\"");
        var env = Marshal.StringToHGlobalUni(block);
        var job = CreateJobObject(IntPtr.Zero, null);
        Info info = default;
        try {
            // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED
            if (job == IntPtr.Zero ||
                !CreateProcess(node, line, IntPtr.Zero, IntPtr.Zero, false, 0x08000404, env, cwd, ref si, out info))
                throw new Win32Exception();
            if (!AssignProcessToJobObject(job, info.process)) {
                var error = new Win32Exception();
                TerminateProcess(info.process, 1);
                throw error;
            }
            if (ResumeThread(info.thread) == uint.MaxValue) throw new Win32Exception();
            if (WaitForSingleObject(info.process, 120000) != 0) throw new TimeoutException("Test controller timeout");
        } finally {
            if (job != IntPtr.Zero) { TerminateJobObject(job, 1); CloseHandle(job); }
            if (info.thread != IntPtr.Zero) CloseHandle(info.thread);
            if (info.process != IntPtr.Zero) CloseHandle(info.process);
            Marshal.FreeHGlobal(env);
            CloseDesktop(desktop);
        }
    }
}
