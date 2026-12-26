using System;
using System.ComponentModel;
using System.Diagnostics;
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
    [StructLayout(LayoutKind.Sequential)]
    struct PerformanceInfo {
        public uint cb;
        public UIntPtr commit, limit, peak, physical, available, cache, kernel, paged, nonpaged, pageSize;
        public uint handles, processes, threads;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr min, max;
        public uint processes;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }

    [DllImport("psapi.dll", SetLastError=true)] static extern bool GetPerformanceInfo(out PerformanceInfo data, uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, ref JobLimits data, uint size);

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

    public sealed class Headroom {
        public ulong AvailableMiB, CommitFreeMiB;
        // Leave 4 GiB of RAM and 6 GiB of commit capacity for other work.
        // Reserve another 2 GiB before admitting one isolated desktop.
        public bool Ready => AvailableMiB >= 6144 && CommitFreeMiB >= 8192;
        public bool Low => AvailableMiB < 4096 || CommitFreeMiB < 6144;
    }
    public static Headroom ReadMemory() {
        if (!GetPerformanceInfo(out var info, (uint)Marshal.SizeOf<PerformanceInfo>())) throw new Win32Exception();
        ulong mib(UIntPtr pages) => pages.ToUInt64() * info.pageSize.ToUInt64() / 1048576;
        return new Headroom {
            AvailableMiB = mib(info.available),
            CommitFreeMiB = info.limit.ToUInt64() > info.commit.ToUInt64() ?
                (info.limit.ToUInt64() - info.commit.ToUInt64()) * info.pageSize.ToUInt64() / 1048576 : 0
        };
    }

    public static void Run(string node, string script, string cwd, string block) {
        if (!ReadMemory().Ready) throw new InvalidOperationException("Insufficient resources before launch");
        string name = "PowertoolsFixture" + Guid.NewGuid().ToString("N");
        IntPtr desktop = CreateDesktop(name, null, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception();
        var si = new Startup { cb=Marshal.SizeOf<Startup>(), desktop=name, flags=1, show=0 };
        var line = new StringBuilder("\"" + node + "\" \"" + script + "\"");
        var env = Marshal.StringToHGlobalUni(block);
        var job = CreateJobObject(IntPtr.Zero, null);
        Info info = default;
        try {
            // KILL_ON_JOB_CLOSE also covers an interrupted controller. Constrain
            // only this new job and its descendants to BELOW_NORMAL priority.
            var limits = new JobLimits { flags=0x2000 | 0x20, priority=0x4000 };
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<JobLimits>()))
                throw new Win32Exception();
            // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED
            if (!CreateProcess(node, line, IntPtr.Zero, IntPtr.Zero, false, 0x08000404, env, cwd, ref si, out info))
                throw new Win32Exception();
            if (!AssignProcessToJobObject(job, info.process)) {
                var error = new Win32Exception();
                TerminateProcess(info.process, 1);
                throw error;
            }
            if (ResumeThread(info.thread) == uint.MaxValue) throw new Win32Exception();
            var timer = Stopwatch.StartNew();
            while (true) {
                uint result = WaitForSingleObject(info.process, 500);
                if (result == 0) break;
                if (result != 258) throw new Win32Exception();
                if (ReadMemory().Low) throw new InvalidOperationException("Fixture stopped to preserve memory");
                if (timer.ElapsedMilliseconds >= 120000) throw new TimeoutException("Test controller timeout");
            }
        } finally {
            if (job != IntPtr.Zero) { TerminateJobObject(job, 1); CloseHandle(job); }
            if (info.thread != IntPtr.Zero) CloseHandle(info.thread);
            if (info.process != IntPtr.Zero) {
                WaitForSingleObject(info.process, 5000);
                CloseHandle(info.process);
            }
            Marshal.FreeHGlobal(env);
            CloseDesktop(desktop);
        }
    }
}
