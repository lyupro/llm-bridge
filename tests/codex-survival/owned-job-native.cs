// OW-098 D57: Own the worker from its first instruction and expose exact Windows process facts.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace D57
{
    public sealed class ProcessFact
    {
        public int pid { get; set; }
        public string created { get; set; }
        public string status { get; set; }
        public int error { get; set; }
    }

    public sealed class Wire
    {
        private readonly BlockingCollection<string> lines = new BlockingCollection<string>(8);
        private readonly Timer expiry;
        private volatile bool closed;

        public Wire(long deadline)
        {
            long remaining = deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (remaining <= 0) ExitImmediately(124);
            expiry = new Timer(delegate { ExitImmediately(124); }, null, remaining, Timeout.Infinite);
            new Thread(Read) { IsBackground = true }.Start();
        }

        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll")]
        private static extern bool TerminateProcess(IntPtr process, uint code);

        private static void ExitImmediately(uint code)
        {
            // CLR shutdown can delay kernel handle closure past the absolute deadline.
            TerminateProcess(GetCurrentProcess(), code);
            Environment.Exit((int)code);
        }

        public string Next()
        {
            GC.KeepAlive(expiry);
            return lines.Take();
        }

        public void MarkClosed() { closed = true; }

        private void Read()
        {
            try
            {
                var utf8 = new UTF8Encoding(false, true);
                var input = new BufferedStream(Console.OpenStandardInput());
                var bytes = new byte[65536];
                int used = 0;
                while (true)
                {
                    int next = input.ReadByte();
                    if (next < 0) ExitImmediately(used != 0 ? 65u : closed ? 0u : 75u);
                    if (next == 10)
                    {
                        if (!lines.TryAdd(utf8.GetString(bytes, 0, used))) ExitImmediately(65);
                        used = 0;
                    }
                    else
                    {
                        if (used == bytes.Length) ExitImmediately(65);
                        bytes[used++] = (byte)next;
                    }
                }
            }
            catch (Exception)
            {
                ExitImmediately(65);
            }
        }
    }

    public sealed class OwnedJob : IDisposable
    {
        private const uint KillOnClose = 0x2000;
        private const uint CreateNoWindow = 0x08000000;
        private const uint ExtendedStartup = 0x00080000;
        private const uint NewProcessGroup = 0x00000200;
        private const uint DetachedProcess = 0x00000008;
        private const uint CreateSuspended = 0x00000004;
        private const uint CreateFlags = CreateNoWindow | ExtendedStartup | NewProcessGroup | DetachedProcess | CreateSuspended;
        private const int ExtendedLimits = 9;
        private const int ProcessIdList = 3;
        private static readonly IntPtr JobListAttribute = new IntPtr(0x0002000D);
        private IntPtr job;
        private ProcessInfo worker;

        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits
        {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcesses;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Limits
        {
            public BasicLimits Basic;
            public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Startup
        {
            public uint Size;
            public IntPtr Reserved, Desktop, Title;
            public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
            public ushort Show, ReservedSize;
            public IntPtr ReservedBytes, Input, Output, Error;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct StartupEx
        {
            public Startup Startup;
            public IntPtr Attributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo
        {
            public IntPtr Process, Thread;
            public int Pid, Tid;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int type, ref Limits data, int length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr job, int type, out Limits data, int length, out int used);
        [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
        private static extern bool QueryList(IntPtr job, int type, IntPtr data, int length, out int used);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetHandleInformation(IntPtr handle, out uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value,
            IntPtr size, IntPtr previous, IntPtr written);
        [DllImport("kernel32.dll")]
        private static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes,
            IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
            ref StartupEx startup, out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        private static Win32Exception NativeError(string operation)
        {
            int code = Marshal.GetLastWin32Error();
            return new Win32Exception(code, operation + " (" + code + "): " + new Win32Exception(code).Message);
        }

        private static void Check(bool success, string operation)
        {
            if (!success) throw NativeError(operation);
        }

        private static void CheckPrivate(IntPtr handle)
        {
            uint flags;
            Check(GetHandleInformation(handle, out flags), "GetHandleInformation");
            if ((flags & 1) != 0) throw new InvalidOperationException("Inheritable ownership handle");
        }

        public OwnedJob()
        {
            job = CreateJobObject(IntPtr.Zero, null);
            Check(job != IntPtr.Zero, "CreateJobObject");
            try
            {
                CheckPrivate(job);
                var limits = new Limits();
                limits.Basic.Flags = KillOnClose;
                int size = Marshal.SizeOf(typeof(Limits));
                Check(SetInformationJobObject(job, ExtendedLimits, ref limits, size), "SetInformationJobObject");
                Limits actual;
                int used;
                Check(QueryInformationJobObject(job, ExtendedLimits, out actual, size, out used), "QueryInformationJobObject");
                if (actual.Basic.Flags != KillOnClose)
                    throw new InvalidOperationException("Job limit flags differ from kill-on-close alone");
            }
            catch
            {
                Dispose();
                throw;
            }
        }

        private static string Quote(string value)
        {
            if (value.IndexOf('\0') >= 0) throw new ArgumentException("Argument contains NUL");
            var result = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in value)
            {
                if (c == '\\')
                {
                    slashes++;
                    continue;
                }
                result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes).Append(c);
                slashes = 0;
            }
            return result.Append('\\', slashes * 2).Append('"').ToString();
        }

        public ProcessFact Start(string executable, string[] arguments, string cwd)
        {
            var command = new StringBuilder(Quote(executable));
            foreach (string argument in arguments) command.Append(' ').Append(Quote(argument));
            var bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            if (bytes == IntPtr.Zero) throw NativeError("Size process attribute list");
            IntPtr list = Marshal.AllocHGlobal(bytes);
            IntPtr value = IntPtr.Zero;
            bool initialized = false;
            try
            {
                Check(InitializeProcThreadAttributeList(list, 1, 0, ref bytes), "Initialize process attributes");
                initialized = true;
                value = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(value, job);
                Check(UpdateProcThreadAttribute(list, 0, JobListAttribute, value, new IntPtr(IntPtr.Size),
                    IntPtr.Zero, IntPtr.Zero), "Set creation-time Job Object assignment");
                var startup = new StartupEx();
                startup.Startup.Size = (uint)Marshal.SizeOf(typeof(StartupEx));
                startup.Startup.Flags = 1; // STARTF_USESHOWWINDOW with SW_HIDE.
                startup.Attributes = list;
                // Atomic assignment leaves no unowned suspended process if the helper dies in CreateProcess.
                Check(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, false, CreateFlags,
                    IntPtr.Zero, cwd, ref startup, out worker), "Create suspended worker in Job Object");
                CheckPrivate(worker.Process);
                CheckPrivate(worker.Thread);
                RequireMember(worker.Process);
                return Fact(worker.Process, worker.Pid);
            }
            catch
            {
                if (worker.Process != IntPtr.Zero) TerminateProcess(worker.Process, 1);
                Dispose();
                throw;
            }
            finally
            {
                if (initialized) DeleteProcThreadAttributeList(list);
                if (value != IntPtr.Zero) Marshal.FreeHGlobal(value);
                Marshal.FreeHGlobal(list);
            }
        }

        private void RequireMember(IntPtr process)
        {
            if (!InJob(process)) throw new InvalidOperationException("Process is outside the private Job Object");
        }

        private bool InJob(IntPtr process)
        {
            bool member;
            Check(IsProcessInJob(process, job, out member), "IsProcessInJob");
            return member;
        }

        public void Resume()
        {
            try
            {
                RequireMember(worker.Process);
                uint previous = ResumeThread(worker.Thread);
                if (previous == uint.MaxValue) throw NativeError("ResumeThread");
                if (previous != 1) throw new InvalidOperationException("Unexpected worker suspend count");
                Release(ref worker.Thread);
            }
            catch
            {
                TerminateProcess(worker.Process, 1);
                Dispose();
                throw;
            }
        }

        public void KillWorker()
        {
            Check(TerminateProcess(worker.Process, 1), "Terminate owned worker");
        }

        public ProcessFact[] Members()
        {
            for (int slots = 16; slots <= 8192; slots *= 2)
            {
                int size = 8 + slots * IntPtr.Size;
                IntPtr data = Marshal.AllocHGlobal(size);
                try
                {
                    int used;
                    if (!QueryList(job, ProcessIdList, data, size, out used))
                    {
                        if (Marshal.GetLastWin32Error() == 234) continue;
                        throw NativeError("Query Job Object membership");
                    }
                    var facts = new List<ProcessFact>();
                    int count = Marshal.ReadInt32(data, 4);
                    for (int i = 0; i < count; i++)
                    {
                        int pid = Marshal.ReadIntPtr(data, 8 + i * IntPtr.Size).ToInt32();
                        IntPtr handle = OpenProcess(0x101000, false, pid);
                        if (handle == IntPtr.Zero && Marshal.GetLastWin32Error() == 87) continue;
                        Check(handle != IntPtr.Zero, "Open Job Object member " + pid);
                        try
                        {
                            if (InJob(handle)) facts.Add(Fact(handle, pid));
                        }
                        finally { CloseHandle(handle); }
                    }
                    return facts.ToArray();
                }
                finally { Marshal.FreeHGlobal(data); }
            }
            throw new InvalidOperationException("Job membership exceeded observation limit");
        }

        private static ProcessFact Fact(IntPtr handle, int pid)
        {
            long created, exited, kernel, user;
            Check(GetProcessTimes(handle, out created, out exited, out kernel, out user), "GetProcessTimes");
            uint wait = WaitForSingleObject(handle, 0);
            if (wait != 0 && wait != 258) throw NativeError("WaitForSingleObject");
            return new ProcessFact { pid = pid, created = created.ToString(CultureInfo.InvariantCulture),
                status = wait == 0 ? "exited" : "alive" };
        }

        public static ProcessFact Observe(int pid)
        {
            IntPtr handle = OpenProcess(0x101000, false, pid);
            if (handle == IntPtr.Zero)
            {
                int error = Marshal.GetLastWin32Error();
                return new ProcessFact { pid = pid, status = error == 87 ? "absent" : "unknown", error = error };
            }
            try { return Fact(handle, pid); }
            finally { CloseHandle(handle); }
        }

        public void CloseJob()
        {
            Check(CloseHandle(job), "Close Job Object");
            job = IntPtr.Zero;
        }

        private static void Release(ref IntPtr handle)
        {
            if (handle == IntPtr.Zero) return;
            CloseHandle(handle);
            handle = IntPtr.Zero;
        }

        public void Dispose()
        {
            Release(ref job);
            Release(ref worker.Thread);
            Release(ref worker.Process);
        }
    }
}
